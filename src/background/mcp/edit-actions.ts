import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { McpExtraHeaderChoice, McpScope } from '../../shared/workspace/mcp';
import { isMcpHeaderName, type McpHeader } from '../../shared/workspace/mcp-source';
import { hidesMcpQuery, shownMcpUrl } from '../../shared/workspace/mcp-url';
import { hasGrantManagePermission, hasVaultManagePermission } from '../capture/permissions';
import { logger } from '../telemetry/logger';
import type { McpMemberSecret } from '../vault/protocol2/service';
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';
import type { McpAddFlow } from './add-flow';
import { publicHttpsUrl } from './http';
import { updateMcpServer, type McpServerChange } from './server-update';
import { mcpServerPath, type McpVaults } from './vault';

export interface McpEditDeps {
  vaults: McpVaults;
  flow: McpAddFlow;
  data: {
    refreshAfterWrite(): Promise<unknown>;
    recordEndedMcpGrant(grant: { vaultId: string; entryId: string; grantId: string }): Promise<void>;
    forgetEndedMcpGrants(grantIds: readonly string[]): Promise<void>;
  };
  accessToken(): Promise<string | null>;
  changed(): void;
}

type Edit = Extract<WorkspaceCommand, { type: 'workspace/mcp-edit' }>;

export async function handleMcpEdit({ vaults, flow, data, accessToken, changed }: McpEditDeps, command: WorkspaceCommand, operation: WorkspaceOperation): Promise<WorkspaceReply | null> {
  if (command.type === 'workspace/revoke-grant' && command.mcpEntryId) {
    const { vaultId, grantId } = command;
    // Recorded before the revocation, so no later reseal here can include it; the revocation itself must not wait on it.
    const recorded = await data.recordEndedMcpGrant({ vaultId, entryId: command.mcpEntryId, grantId })
      .then(() => true, () => { logger.error('ended MCP grant not stored'); return false; });
    try {
      await operation.request(`/api/vaults/${vaultId}/grants/${grantId}`, 'DELETE', {});
    } catch (error) {
      // An answer says the grant stays active, and an active grant must keep its packages. Without one it may have ended.
      if (recorded && error instanceof WorkspaceError && error.httpStatus !== undefined) await data.forgetEndedMcpGrants([grantId]).catch(() => undefined);
      throw error;
    }
    return { ok: true, data: null };
  }
  if (command.type === 'workspace/mcp-grant-scope-view') {
    const { vaultId, entryId, grantId } = command;
    const scope = await vaults.open(vaultId, operation, async vault => vault.grantScope(await vault.readServer(entryId), grantId));
    return { ok: true, data: { scope } };
  }
  if (command.type === 'workspace/mcp-grant-scope') {
    const { vaultId, entryId, grantId } = command;
    const token = await accessToken();
    // The backend asks for both: the server's secret opens only with VaultManage, and the decision is GrantManage.
    if (!hasVaultManagePermission(token) || !hasGrantManagePermission(token)) throw new WorkspaceError('forbidden');
    await vaults.open(vaultId, operation, async vault => {
      const body = await vault.sealScopeChange(await vault.readServer(entryId), grantId, canonicalScope(command.scope));
      vault.assertCurrent();
      await operation.request(`${mcpServerPath(vaultId, entryId)}/grants/${grantId}/scope`, 'PUT', body);
    });
    return { ok: true, data: null };
  }
  if (command.type === 'workspace/mcp-edit') {
    await vaults.open(command.vaultId, operation, async vault => {
      const current = await vault.readShownServer(command.entryId, command.revision);
      await updateMcpServer(vault, operation, current, inPlaceChange(current.secret, command));
    });
    await data.refreshAfterWrite().catch(() => undefined);
    changed();
    return { ok: true, data: null };
  }
  if (command.type === 'workspace/mcp-edit-connect') {
    const { vaultId, entryId, revision, name, description, icon, color, extraHeaders } = command;
    const { content } = await vaults.open(vaultId, operation, async vault => (await vault.readShownServer(entryId, revision)).secret);
    const url = editedUrl(command.url, content.server.url);
    operation.assertCurrent();
    await flow.startEdit({ vaultId, entryId, revision, name, description, icon, color, ...(content.auth.kind === 'oauth' ? { previousIssuer: content.auth.issuer } : {}) }, {
      url, headers: headersFor(content, url, extraHeaders), method: command.authKind,
    });
    return { ok: true, data: flow.view() };
  }
  return null;
}

function inPlaceChange({ content }: McpMemberSecret, { name, description, icon, color, header, extraHeaders: choice }: Edit): McpServerChange {
  const presentation = { name, description, icon, color };
  if (!header) return { ...presentation, resetConnection: false };
  const { auth, server } = content;
  // Anything that concerns a sign-in goes through the connect step: the stored tokens must not meet a new address.
  if (auth.kind !== 'header' || !isMcpHeaderName(header.name)) throw new WorkspaceError('invalid');
  const nextUrl = editedUrl(header.url, server.url);
  const url = publicHttpsUrl(nextUrl);
  if (!url || hidesMcpQuery(nextUrl)) throw new WorkspaceError('invalid');
  // The key was given for the old host. The popup asks; this makes sure that nothing saves without the answer.
  if (url.origin !== new URL(server.url).origin && header.keyEntryId === auth.keyEntryId && header.confirmedHost !== url.host) throw new WorkspaceError('invalid');
  const changed = nextUrl !== server.url || header.keyEntryId !== auth.keyEntryId || header.name !== auth.headerName;
  return {
    ...presentation, resetConnection: changed,
    config: { url: nextUrl, host: url.hostname, auth: { ...auth, headerName: header.name, keyEntryId: header.keyEntryId, prefix: prefixFor(auth, header.name) },
      extraHeaders: headersFor(content, nextUrl, choice).filter(item => item.name.toLowerCase() !== header.name.toLowerCase()) },
  };
}

/** Extra headers can hold secrets too, so they go to another origin only when the member said so. */
function headersFor({ server, extraHeaders }: McpMemberSecret['content'], url: string, choice: McpExtraHeaderChoice | undefined): McpHeader[] {
  if (choice === 'remove' || extraHeaders.length === 0) return [];
  if (choice !== 'keep' && publicHttpsUrl(url)?.origin !== new URL(server.url).origin) throw new WorkspaceError('invalid');
  return extraHeaders;
}

/** A scheme belongs to `Authorization`; another header carries the bare key. */
const prefixFor = (auth: { headerName: string; prefix: string }, name: string): string =>
  name.toLowerCase() === auth.headerName.toLowerCase() ? auth.prefix : name.toLowerCase() === 'authorization' ? 'Bearer ' : '';

/** The popup never sees the query, so an address it returns unchanged is the stored one. */
const editedUrl = (shown: string, stored: string): string => shown.trim() === shownMcpUrl(stored) ? stored : shown.trim();

/** Tool names once each and sorted, as the scope copy stores them. */
function canonicalScope(scope: McpScope): McpScope {
  return scope.kind === 'selected' ? { kind: 'selected', tools: [...new Set(scope.tools)].sort() } : { kind: scope.kind };
}
