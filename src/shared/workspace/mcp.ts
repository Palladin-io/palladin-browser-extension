/**
 * What the popup may know about an MCP server. The worker keeps the keys, tokens, sealed
 * objects, header values and the full URL; none of them has a field here.
 */
export const MCP_TOOL_CLASSIFICATIONS = ['read', 'write', 'destructive'] as const;
export type McpToolClassification = (typeof MCP_TOOL_CLASSIFICATIONS)[number];
export type McpToolAccess = McpToolClassification | 'unknown';
export const MCP_SETTINGS = ['agentsCanReconnect', 'autoApproveToolChanges'] as const;
export type McpSetting = (typeof MCP_SETTINGS)[number];
export type McpConnectionState = 'connected' | 'reconnectRecommended' | 'reconnectRequired';

export interface McpToolView {
  name: string;
  description: string;
  access: McpToolAccess;
  /** What the server's own hints say; `access` differs only after a member's choice. */
  serverAccess: McpToolAccess;
  classifiedByMember: boolean;
  /** Set for 7 days after a catalog update added or changed the tool. */
  recentChange: 'added' | 'changed' | null;
  /** The description is cut and nothing proves the shown part. */
  descriptionShortened: boolean;
}

/** The tools one Agent may call: by access, or by name. */
export const MCP_SCOPE_KINDS = ['all', 'readWrite', 'readOnly', 'selected'] as const;
export type McpScope = { kind: Exclude<(typeof MCP_SCOPE_KINDS)[number], 'selected'> } | { kind: 'selected'; tools: string[] };
export const MAX_MCP_SCOPE_TOOLS = 1000;

/** `state` only reads; `dismiss` also refuses another account that waits for a confirmation. */
export const MCP_RECONNECT_ACTIONS = ['start', 'state', 'confirm', 'dismiss'] as const;
/** The member's answer about extra headers when a server moves to another origin. */
export const MCP_EXTRA_HEADER_CHOICES = ['keep', 'remove'] as const;
export type McpExtraHeaderChoice = (typeof MCP_EXTRA_HEADER_CHOICES)[number];
export type McpReconnectError = 'recipient-changed' | 'older-data' | 'failed' | 'denied' | 'access-needed' | 'sign-in-unsupported' | 'account-mismatch';
/** The sign-in window closes the popup, so the worker keeps the outcome until the member has seen it or the Vault locks. */
export type McpReconnectView =
  | { phase: 'running' }
  /** Another account signed in. Its tokens are stored only after a confirmation; the old session has ended already. */
  | { phase: 'account-mismatch'; currentAccount: string | null; newAccount: string | null }
  | { phase: 'failed'; error: McpReconnectError; agentId?: string }
  | { phase: 'connected'; previousSessionMayRemain: boolean };

export interface McpServerView extends Record<McpSetting, boolean> {
  /** Names the exact policy and catalog on the screen; a change applies to these and nothing newer. */
  viewId: string;
  /** The Entry revision an edit of this view replaces. */
  revision: string;
  /** Without the values of its query; see `shownMcpUrl`. */
  url: string;
  /** The host that signs members in; null for an API key. */
  signInHost: string | null;
  /** Names only; the values stay in the worker. */
  extraHeaderNames: string[];
  /** Of the stored sign-in; empty for an API key. */
  scopes: string[];
  /** Sent before the API key, for example `Bearer `; null for a sign-in. */
  headerPrefix: string | null;
  /** This device has seen a newer revision; nothing may be changed or granted from this one. */
  olderThanSeen: boolean;
  /** The header that carries the API key; null for a sign-in. */
  headerName: string | null;
  description: string | null;
  authKind: 'oauth' | 'header';
  connectionState: McpConnectionState;
  /** The outcome of a sign-in started here; null when there is nothing to show. */
  reconnect: McpReconnectView | null;
  /** The hosts a new sign-in asks for; null for an API key and in a browser that opens no sign-in window. */
  signInOrigins: string[] | null;
  lastRefreshedAt: string | null;
  /** Null for an API key and when the state of the sign-in cannot be read. */
  autoRefresh: boolean | null;
  /** Entries of the same Vault. */
  apiKeyEntryId: string | null;
  signInEntryId: string | null;
  canChangePolicy: boolean;
  /** Null when the catalog does not open or is not the one a member approved. */
  tools: McpToolView[] | null;
  /** Count only: the names of skipped tools are unverified text from the server. */
  skippedToolCount: number;
}
