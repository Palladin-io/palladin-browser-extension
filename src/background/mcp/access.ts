/** Optional host access. The popup asks for it from a click; the prompt may close the popup, so the worker waits for the answer. */
import { originPattern } from '../../shared/workspace/mcp-access';
import { WorkspaceError } from '../workspace/service';

export interface McpAccess {
  contains(origins: readonly string[]): Promise<boolean>;
  onAdded(listener: () => void): () => void;
  remove(origins: readonly string[]): Promise<void>;
}

const ANSWER_TIMEOUT_MS = 2 * 60_000;

/** Returns the origins that were allowed just now. */
export async function waitForAccess(access: McpAccess, origins: readonly string[], signal: AbortSignal): Promise<string[]> {
  const missing: string[] = [];
  for (const origin of origins) if (!await access.contains([origin])) missing.push(origin);
  if (missing.length === 0) return [];
  await new Promise<void>((resolve, reject) => {
    const refuse = () => { finish(); reject(new WorkspaceError('access-needed')); };
    const timer = setTimeout(refuse, ANSWER_TIMEOUT_MS);
    const check = () => void access.contains(missing).then(granted => { if (granted) { finish(); resolve(); } });
    const off = access.onAdded(check);
    const finish = () => { clearTimeout(timer); off(); signal.removeEventListener('abort', refuse); };
    if (signal.aborted) { refuse(); return; }
    signal.addEventListener('abort', refuse);
    check();
  });
  return missing;
}

/** `chrome.permissions` with match patterns; a browser without the API has no access. */
export const browserMcpAccess: McpAccess = {
  contains: origins => chrome.permissions.contains({ origins: origins.map(originPattern) }).catch(() => false),
  onAdded(listener) {
    const added = chrome.permissions.onAdded as chrome.events.Event<() => void>;
    added.addListener(listener);
    return () => added.removeListener(listener);
  },
  remove: async origins => { await chrome.permissions.remove({ origins: origins.map(originPattern) }).catch(() => false); },
};
