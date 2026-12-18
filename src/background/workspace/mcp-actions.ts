import { mcpToolAccess, type McpCatalogTool, type McpCatalogV1, type McpToolPolicyV1 } from '@palladin/crypto';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { McpServerView, McpToolAccess, McpToolClassification, McpToolView } from '../../shared/workspace/mcp';
import { shownMcpUrl } from '../../shared/workspace/mcp-url';
import { hasGrantManagePermission, hasVaultManagePermission } from '../capture/permissions';
import type { McpConnections } from '../mcp/connections';
import { listMcpServers } from '../mcp/upkeep';
import type { Protocol2SessionAccessor, Protocol2VaultDataService } from '../vault/protocol2/service';
import {
  mcpAuditToolRef, mcpRefreshesItself, openCurrentMcpCatalog, openMcpPolicy, sealMcpProposalAsCatalog, sealNextMcpPolicy,
  takeMcpServerMaterial, withAutoApproveToolChanges, withToolClassification,
  type McpProposalResponse, type McpServerMaterial, type McpServerResponse,
} from './mcp-server';
import { WorkspaceError, type WorkspaceOperation } from './service';

type McpCommand = Extract<WorkspaceCommand, { type: 'workspace/mcp-server' | 'workspace/mcp-setting' | 'workspace/mcp-classify-tool' }>;
interface McpScope { vaultId: string; entryId: string }

/** The exact state on a member's screen, which the next policy write replaces. It holds no key or token. */
interface ShownServer extends McpScope {
  policyRevision: string;
  policy: McpToolPolicyV1;
  catalogRevision: string;
  catalog: McpCatalogV1 | null;
  proposal: McpProposalResponse | null;
}

const MAX_SHOWN_SERVERS = 10;
const RECENT_CHANGE_MS = 7 * 24 * 60 * 60 * 1000;

export class McpActions {
  private readonly shown = new Map<string, ShownServer>();
  /** Highest token state revision seen per server in this unlock session; an older answer is a replay. */
  private readonly seenStateRevisions = new Map<string, bigint>();

  constructor(private readonly deps: {
    data: Pick<Protocol2VaultDataService, 'revealMcpServer' | 'refreshAfterWrite' | 'entryRevisionFloor'>;
    session: Pick<Protocol2SessionAccessor, 'getAccessToken'>;
    connections: Pick<McpConnections, 'view' | 'originsFor' | 'stateOf' | 'start' | 'confirm' | 'dismiss'>;
    randomUUID(): string;
  }) {}

  clear(): void {
    this.shown.clear();
    this.seenStateRevisions.clear();
  }

  async handle(command: WorkspaceCommand, operation: WorkspaceOperation): Promise<WorkspaceReply | null> {
    switch (command.type) {
      case 'workspace/mcp-server':
        return { ok: true, data: await this.load(command, operation) };
      case 'workspace/mcp-servers': {
        const servers = (await listMcpServers(operation)).filter(server => this.deps.connections.stateOf(server, server) === 'reconnectRequired');
        return { ok: true, data: { reconnectRequired: servers.map(({ vaultId, entryId }) => ({ vaultId, entryId })) } };
      }
      case 'workspace/mcp-reconnect': {
        const { connections } = this.deps;
        if (command.action === 'start') connections.start(command, command.revision);
        else if (command.action !== 'state') connections[command.action](command);
        return { ok: true, data: connections.view(command) };
      }
      case 'workspace/mcp-setting':
        await this.changeSetting(command, operation);
        return { ok: true, data: null };
      case 'workspace/mcp-classify-tool':
        await this.classifyTool(command, operation);
        return { ok: true, data: null };
      default:
        return null;
    }
  }

  private async load(scope: McpScope, operation: WorkspaceOperation): Promise<McpServerView> {
    try {
      return await this.open(scope, operation);
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      // The local ciphertext can be behind the server, for example after another client rotated the keys.
      await this.deps.data.refreshAfterWrite();
      operation.assertCurrent();
      return this.open(scope, operation);
    }
  }

  private async open(scope: McpScope, operation: WorkspaceOperation): Promise<McpServerView> {
    const response = await operation.request(serverPath(scope), 'GET') as McpServerResponse;
    this.assertNotReplayed(scope, response.stateRevision);
    const token = await this.deps.session.getAccessToken();
    // Policy and access work needs the server's secret, which only VaultManage opens.
    const canChangePolicy = hasGrantManagePermission(token) && hasVaultManagePermission(token);
    return this.withMaterial(scope, operation, (material, { description, signInEntryId, revision, extraHeaderNames, olderThanSeen }) => {
      const policy = openMcpPolicy(material, response);
      const catalog = openCurrentMcpCatalog(material, response, policy);
      const { policyRevision, catalogRevision, proposal, lastRefreshedAt } = response;
      const { connections } = this.deps;
      return {
        viewId: this.remember({ vaultId: scope.vaultId, entryId: scope.entryId, policyRevision, policy, catalogRevision, catalog, proposal }),
        revision, url: shownMcpUrl(material.serverUrl), signInHost: material.auth.kind === 'oauth' ? new URL(material.auth.issuer).host : null, headerName: material.auth.kind === 'header' ? material.auth.headerName : null,
        olderThanSeen, extraHeaderNames, scopes: material.auth.kind === 'oauth' ? material.auth.scopes : [],
        headerPrefix: material.auth.kind === 'header' ? material.auth.prefix : null, description, signInEntryId, lastRefreshedAt, canChangePolicy,
        connectionState: connections.stateOf(scope, response), reconnect: connections.view(scope),
        signInOrigins: material.auth.kind === 'oauth' ? connections.originsFor(scope, material.auth.issuer) : null,
        authKind: material.auth.kind,
        apiKeyEntryId: material.auth.kind === 'header' ? material.auth.keyEntryId : null,
        autoRefresh: mcpRefreshesItself(material, response),
        // The stricter of the two values applies, as in the Agent runtime.
        agentsCanReconnect: response.agentsCanReconnect && policy.agentsCanReconnect,
        autoApproveToolChanges: response.autoApproveToolChanges && policy.autoApproveToolChanges,
        tools: catalog && toolViews(catalog, policy),
        skippedToolCount: catalog?.skippedToolCount ?? 0,
      };
    });
  }

  private async changeSetting(command: Extract<McpCommand, { type: 'workspace/mcp-setting' }>, operation: WorkspaceOperation): Promise<void> {
    const { setting, enabled } = command;
    const shown = this.shownTo(command);
    await this.withMaterial(command, operation, async (material, { olderThanSeen }) => {
      if (olderThanSeen) throw new WorkspaceError('older-data');
      if (setting === 'agentsCanReconnect') {
        await this.savePolicy(command, material, { ...shown.policy, agentsCanReconnect: enabled }, operation);
        return;
      }
      const policy = withAutoApproveToolChanges(shown.policy, enabled, shown.catalog);
      // Sealed first, because saving the policy deletes the proposal. One made for an older catalog is left to the Agent runtime.
      const publication = enabled && shown.catalog && shown.proposal?.baseCatalogRevision === shown.catalogRevision
        ? sealMcpProposalAsCatalog(material, shown.catalog, shown.proposal) : null;
      await this.savePolicy(command, material, policy, operation, enabled ? {} : { expectedCatalogRevision: shown.catalogRevision });
      // The setting is already saved. When this fails, for example because an Agent was faster, the Agent runtime publishes the same tools.
      if (publication) await operation.request(`${serverPath(command)}/catalog`, 'PUT', { expectedCatalogRevision: shown.catalogRevision, ...publication })
        .catch(() => undefined);
    });
  }

  private async classifyTool(command: Extract<McpCommand, { type: 'workspace/mcp-classify-tool' }>, operation: WorkspaceOperation): Promise<void> {
    const { policy, catalog } = this.shownTo(command);
    const tool = catalog?.tools.find(candidate => candidate.name === command.tool);
    if (!tool) throw new WorkspaceError('invalid');
    const from = mcpToolAccess(tool.annotations, classificationOf(policy, tool.name));
    const to = mcpToolAccess(tool.annotations, command.access);
    await this.withMaterial(command, operation, (material, { olderThanSeen }) => olderThanSeen ? Promise.reject(new WorkspaceError('older-data')) : this.savePolicy(
      command, material, withToolClassification(policy, tool.name, command.access), operation,
      // The same class chosen by hand changes nothing that the audit log compares.
      from === to ? {} : { classificationChange: { toolRef: mcpAuditToolRef(material, tool.name), from, to } },
    ));
  }

  private async savePolicy(
    view: McpScope & { viewId: string }, material: McpServerMaterial, policy: McpToolPolicyV1, operation: WorkspaceOperation,
    extra: { expectedCatalogRevision?: string; classificationChange?: { toolRef: string; from: McpToolAccess; to: McpToolAccess } } = {},
  ): Promise<void> {
    const { policyRevision } = this.shownTo(view);
    await operation.request(`${serverPath(view)}/policy`, 'PUT', {
      expectedPolicyRevision: policyRevision,
      policy: sealNextMcpPolicy(material, policyRevision, policy),
      autoApproveToolChanges: policy.autoApproveToolChanges,
      agentsCanReconnect: policy.agentsCanReconnect,
      ...extra,
    });
    this.shown.delete(view.viewId);
  }

  /** Opens the keys for one operation and always frees them. */
  private async withMaterial<T>(
    scope: McpScope, operation: WorkspaceOperation,
    use: (material: McpServerMaterial, entry: { description: string | null; signInEntryId: string | null; revision: string; olderThanSeen: boolean; extraHeaderNames: string[] }) => T | Promise<T>,
  ): Promise<T> {
    const { organizationId, revision, secret } = await this.deps.data.revealMcpServer(scope.vaultId, scope.entryId);
    const floor = await this.deps.data.entryRevisionFloor(scope.vaultId, scope.entryId);
    operation.assertCurrent();
    const olderThanSeen = floor !== null && BigInt(revision) < BigInt(floor);
    const material = takeMcpServerMaterial(secret, { organizationId, vaultId: scope.vaultId, entryId: scope.entryId });
    try {
      return await use(material, { description: secret.description, signInEntryId: secret.content.signInEntryId, revision, olderThanSeen, extraHeaderNames: secret.content.extraHeaders.map(header => header.name) });
    } finally {
      material.release();
    }
  }

  private remember(server: ShownServer): string {
    while (this.shown.size >= MAX_SHOWN_SERVERS) this.shown.delete(this.shown.keys().next().value!);
    const viewId = this.deps.randomUUID();
    this.shown.set(viewId, server);
    return viewId;
  }

  private shownTo({ viewId, vaultId, entryId }: McpScope & { viewId: string }): ShownServer {
    const shown = this.shown.get(viewId);
    if (!shown || shown.vaultId !== vaultId || shown.entryId !== entryId) throw new WorkspaceError('conflict');
    return shown;
  }

  private assertNotReplayed({ vaultId, entryId }: McpScope, stateRevision: string | null): void {
    if (stateRevision === null) return;
    const key = `${vaultId}:${entryId}`;
    const revision = BigInt(stateRevision);
    const seen = this.seenStateRevisions.get(key);
    if (seen !== undefined && revision < seen) throw new WorkspaceError('response');
    this.seenStateRevisions.set(key, revision);
  }
}

const serverPath = ({ vaultId, entryId }: McpScope): string => `/api/vaults/${vaultId}/mcp-servers/${entryId}`;

const classificationOf = (policy: McpToolPolicyV1, tool: string): McpToolClassification | null =>
  policy.classifications.find(item => item.tool === tool)?.access ?? null;

function toolViews(catalog: McpCatalogV1, policy: McpToolPolicyV1): McpToolView[] {
  const classifications = new Map(policy.classifications.map(({ tool, access }) => [tool, access]));
  const recentSince = Date.now() - RECENT_CHANGE_MS;
  return catalog.tools.map((tool: McpCatalogTool) => {
    const classification = classifications.get(tool.name) ?? null;
    return {
      name: tool.name,
      description: tool.description,
      access: mcpToolAccess(tool.annotations, classification),
      serverAccess: mcpToolAccess(tool.annotations),
      classifiedByMember: classification !== null,
      recentChange: tool.change && Date.parse(tool.change.at) >= recentSince ? tool.change.kind : null,
      descriptionShortened: tool.reduced?.description !== undefined,
    };
  });
}
