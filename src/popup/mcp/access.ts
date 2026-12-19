import { originPattern } from '../../shared/workspace/mcp-access';

/**
 * Asks for access to the hosts of one step. It must be called directly from the click, before anything is awaited.
 * The prompt may close the popup; the worker then sees the answer on its own.
 */
export function requestMcpAccess(origins: readonly string[]): Promise<boolean> {
  try {
    return chrome.permissions.request({ origins: origins.map(originPattern) }).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/** Whether the hosts are allowed already. Started next to the request, not awaited before it, so the click keeps its gesture. */
export function hasMcpAccess(origins: readonly string[]): Promise<boolean> {
  try {
    return chrome.permissions.contains({ origins: origins.map(originPattern) }).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/** Gives back access that a click asked for when nothing went on to use it. */
export async function removeMcpAccess(origins: readonly string[]): Promise<void> {
  try {
    await chrome.permissions.remove({ origins: origins.map(originPattern) });
  } catch {
    // Nothing more to do: the worker gives access back again with its flow.
  }
}
