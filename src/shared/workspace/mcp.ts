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

export interface McpServerView extends Record<McpSetting, boolean> {
  /** Names the exact policy and catalog on the screen; a change applies to these and nothing newer. */
  viewId: string;
  description: string | null;
  authKind: 'oauth' | 'header';
  connectionState: McpConnectionState;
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
