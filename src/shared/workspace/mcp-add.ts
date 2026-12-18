import type { McpToolView } from './mcp';

export type McpAddStep = 'offered' | 'detecting' | 'signin' | 'waiting' | 'denied' | 'connected' | 'apikey' | 'apikey-ok' | 'apikey-failed' | 'tools';
export type McpAddError =
  | 'detect-failed' | 'auth-not-required' | 'sign-in-unsupported' | 'access-needed' | 'connect-failed' | 'tools-failed' | 'tools-too-many' | 'save-failed' | 'changed-meanwhile' | 'older-data' | 'recipient-changed' | 'forbidden';

/**
 * What the popup may know about a server that is being added. The browser closes the popup when a permission or
 * sign-in window opens, so the worker holds the flow and the popup reads this view until the work is done.
 * Keys, tokens and header values stay in the worker; only header names have a field here.
 */
export interface McpAddView {
  flowId: string;
  /** A stored server whose address or sign-in changes; null when one is added. */
  editing: { name: string; icon?: string; color?: string } | null;
  /** Also asked for with the next click, to end the sign-in an edit replaces. Nothing depends on it. */
  previousSignInOrigins: string[];
  step: McpAddStep;
  /** Work on the shown step; the popup reads the view again until it is null. */
  busy: 'test' | 'tools' | 'save' | null;
  error: McpAddError | null;
  /** The Agent a `recipient-changed` is about. */
  errorAgentId: string | null;
  host: string;
  /** Without the values of its query. */
  address: string;
  name: string;
  /** The Vault the server goes to; an existing key has to be in it. */
  vaultId: string;
  signIn: {
    authorizationServer: string;
    scopes: string[];
    /** Asked for from the click that starts the sign-in. */
    origins: string[];
    /** False in a browser that cannot open a sign-in window for an extension. */
    available: boolean;
  } | null;
  connection: { account: string | null; scopes: string[]; expiresAt: string | null; automaticRefresh: boolean } | null;
  headerName: string;
  /** The names to choose the key from, when the pasted headers do not tell. */
  headerOptions: string[] | null;
  /** The worker holds a pasted or typed key value. */
  hasKey: boolean;
  extraHeaderNames: string[];
  tools: McpToolView[] | null;
  skippedToolCount: number;
  /** Set once the server is stored; the worker then forgets the flow. */
  saved: { vaultId: string; entryId: string } | null;
}
