/** What the browser gives the MCP client. Tests replace all of it. */
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';
import { browserMcpAccess, type McpAccess } from './access';
import type { McpIdentity, McpOAuthDeps } from './oauth-client';

export interface McpClock {
  now(): number;
  /** Ends early, with an error, when the signal is aborted. */
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

export interface McpPlatform {
  fetch: typeof fetch;
  identity(): McpIdentity | null;
  access: McpAccess;
  clientName: string;
  clock: McpClock;
}

export const browserMcpPlatform = (clientName: string): McpPlatform => ({
  fetch: (...args) => fetch(...args),
  identity: () => typeof chrome.identity?.launchWebAuthFlow === 'function' ? {
    redirectUri: chrome.identity.getRedirectURL('mcp'),
    launch: (url, interactive) => chrome.identity.launchWebAuthFlow({ url, interactive }),
  } : null,
  access: browserMcpAccess,
  clientName,
  clock: {
    now: () => Date.now(),
    sleep: (milliseconds, signal) => new Promise((resolve, reject) => {
      const stop = () => { clearTimeout(timer); reject(new WorkspaceError('locked')); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, milliseconds);
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    }),
  },
});

/** For revoking alone: it needs access to the provider, but no Palladin session. */
export const detachedOAuth = ({ fetch, clientName, clock, access }: McpPlatform): McpOAuthDeps => ({
  fetch, clientName, now: () => clock.now(), identity: () => null, hasAccess: origins => access.contains(origins), clientMetadataUrl: async () => null,
});

/** The sign-in client of one operation. The address of the metadata document comes from the connected backend only. */
export function oauthFor(platform: McpPlatform, operation: WorkspaceOperation): McpOAuthDeps {
  let document: Promise<string | null> | undefined;
  return {
    fetch: platform.fetch, identity: () => platform.identity(), clientName: platform.clientName, now: () => platform.clock.now(),
    hasAccess: origins => platform.access.contains(origins),
    clientMetadataUrl: () => document ??= operation.request('/api/mcp-oauth-client', 'GET')
      .then(answer => (answer as { clientMetadataUrl?: string | null }).clientMetadataUrl ?? null),
  };
}
