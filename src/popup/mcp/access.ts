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
