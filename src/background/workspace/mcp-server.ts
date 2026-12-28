/** The sealed objects of one MCP server. Everything here works on core key handles that the caller releases. */
import {
  mcpApprovedToolsDigest, mcpKeyHandles, mcpServerOrigin, mcpToolRef, openApprovedMcpCatalog, openMcpCatalog, openMcpCatalogProposal,
  openMcpTokenState, openMcpToolPolicy, sealMcpCatalog, sealMcpToolPolicy,
  type McpAuth, type McpCatalogTool, type McpCatalogV1, type McpEntryScope, type McpObjectEnvelope, type McpToolPolicyV1,
} from '@palladin/crypto';
import type { McpConnectionState, McpToolClassification } from '../../shared/workspace/mcp';
import type { McpMemberSecret } from '../vault/protocol2/service';

/** `GET …/mcp-servers/{entryId}`. The server cannot read the name, host, tools or classifications. */
export interface McpServerResponse {
  connectionState: McpConnectionState;
  lastRefreshedAt: string | null;
  autoApproveToolChanges: boolean;
  agentsCanReconnect: boolean;
  policyRevision: string;
  policy: McpObjectEnvelope;
  catalogRevision: string;
  catalog: McpObjectEnvelope;
  proposal: McpProposalResponse | null;
  stateRevision: string | null;
  tokenState: McpObjectEnvelope | null;
}

export interface McpProposalResponse {
  baseCatalogRevision: string;
  proposal: McpObjectEnvelope;
}

export interface McpCatalogChanges { added: string[]; changed: string[]; removed: string[] }

export interface McpServerMaterial {
  scope: McpEntryScope;
  /** The version of both the state and the policy key; the only source of the expected `keyVersion`. */
  stateKeyVersion: number;
  keys: ReturnType<typeof mcpKeyHandles>;
  serverUrl: string;
  auth: McpAuth;
  release(): void;
}

/** The caller drops `secret` afterwards: its content still holds the key values. */
export function takeMcpServerMaterial(secret: McpMemberSecret, scope: McpEntryScope): McpServerMaterial {
  const { content } = secret;
  const keys = mcpKeyHandles(content);
  return {
    scope, keys, stateKeyVersion: content.stateKey.version, serverUrl: content.server.url, auth: content.auth,
    release: () => { for (const key of Object.values(keys)) key.free(); },
  };
}

export function openMcpPolicy({ scope, keys, stateKeyVersion }: McpServerMaterial, sealed: Pick<McpServerResponse, 'policy' | 'policyRevision'>): McpToolPolicyV1 {
  return openMcpToolPolicy(keys.policyKey, { ...scope, policyRevision: sealed.policyRevision, stateKeyVersion }, sealed.policy);
}

/** Null when the catalog does not open or is not the one a member approved; its tools must not be shown then. */
export function openCurrentMcpCatalog({ scope, keys }: McpServerMaterial, sealed: McpServerResponse, policy: McpToolPolicyV1): McpCatalogV1 | null {
  const expected = { ...scope, catalogRevision: sealed.catalogRevision };
  try {
    // The server's setting alone cannot switch the approval check off: the sealed policy must agree.
    if (sealed.autoApproveToolChanges && policy.autoApproveToolChanges) return openMcpCatalog(keys.catalogKey, expected, sealed.catalog);
    const { approvedCatalogRef, approvedToolsDigest } = policy;
    if (approvedCatalogRef === null || approvedToolsDigest === null) return null;
    return openApprovedMcpCatalog(keys.catalogKey, { ...expected, approvedCatalogRef, approvedToolsDigest }, sealed.catalog);
  } catch {
    return null;
  }
}

/** Opens the token state only to see whether it can renew itself; no token leaves this function. */
export function mcpRefreshesItself({ scope, keys, stateKeyVersion, auth, serverUrl }: McpServerMaterial, sealed: McpServerResponse): boolean | null {
  if (auth.kind !== 'oauth' || !sealed.tokenState || sealed.stateRevision === null) return null;
  try {
    return openMcpTokenState(keys.stateKey, {
      ...scope, stateRevision: sealed.stateRevision, stateKeyVersion, issuer: auth.issuer, serverOrigin: mcpServerOrigin(serverUrl),
    }, sealed.tokenState).refreshToken !== null;
  } catch {
    return null;
  }
}

const nextRevision = (revision: string): string => (BigInt(revision) + 1n).toString();

export function sealNextMcpPolicy({ scope, keys, stateKeyVersion }: McpServerMaterial, policyRevision: string, policy: McpToolPolicyV1): McpObjectEnvelope {
  return sealMcpToolPolicy(keys.policyKey, { ...scope, policyRevision: nextRevision(policyRevision), stateKeyVersion }, policy);
}

/** Switching automatic approval off approves exactly `displayed`, the catalog on the member's screen. */
export function withAutoApproveToolChanges(policy: McpToolPolicyV1, autoApproveToolChanges: boolean, displayed: McpCatalogV1 | null): McpToolPolicyV1 {
  if (autoApproveToolChanges) return { ...policy, autoApproveToolChanges, approvedCatalogRef: null, approvedToolsDigest: null };
  if (!displayed) throw new Error('A tool catalog that did not open cannot be approved');
  return {
    ...policy, autoApproveToolChanges,
    approvedCatalogRef: displayed.catalogRef, approvedToolsDigest: mcpApprovedToolsDigest(displayed.tools),
  };
}

/** `access: null` returns the tool to the server's own hints. */
export function withToolClassification(policy: McpToolPolicyV1, tool: string, access: McpToolClassification | null): McpToolPolicyV1 {
  const others = policy.classifications.filter(item => item.tool !== tool);
  const classifications = access === null ? others : [...others, { tool, access }];
  // Tool names are ASCII, so code unit order is the byte order the format asks for.
  return { ...policy, classifications: classifications.sort((left, right) => left.tool < right.tool ? -1 : 1) };
}

/** The keyed name the audit log stores instead of the tool's name. */
export const mcpAuditToolRef = ({ scope, keys }: McpServerMaterial, tool: string): string => mcpToolRef(keys.catalogKey, scope, tool);

/**
 * Publishes a proposal made for the current catalog. Its producer compared full definitions, so its
 * `change` marks and removed tools are final and the document is sealed unchanged as the next catalog.
 */
export function sealMcpProposalAsCatalog(
  material: McpServerMaterial, stored: McpCatalogV1, { baseCatalogRevision, proposal }: McpProposalResponse,
): { catalogRef: string; catalog: McpObjectEnvelope; changes: McpCatalogChanges } {
  const { scope, keys } = material;
  const next = openMcpCatalogProposal(keys.catalogKey, { ...scope, baseCatalogRevision }, proposal);
  const before = new Map(stored.tools.map(tool => [tool.name, tool]));
  const changes: McpCatalogChanges = { added: [], changed: [], removed: [] };
  for (const tool of next.tools) {
    const known = before.get(tool.name);
    before.delete(tool.name);
    if (!known) changes.added.push(mcpAuditToolRef(material, tool.name));
    else if (isMarkedAsChanged(known, tool)) changes.changed.push(mcpAuditToolRef(material, tool.name));
  }
  for (const name of before.keys()) changes.removed.push(mcpAuditToolRef(material, name));
  return {
    catalogRef: next.catalogRef, changes,
    catalog: sealMcpCatalog(keys.catalogKey, { ...scope, catalogRevision: nextRevision(baseCatalogRevision) }, next),
  };
}

/** With an equal digest a new mark reports a false shortened text. A different reduction alone is no change. */
function isMarkedAsChanged(known: McpCatalogTool, tool: McpCatalogTool): boolean {
  return known.toolDigest !== tool.toolDigest || known.change?.kind !== tool.change?.kind || known.change?.at !== tool.change?.at;
}
