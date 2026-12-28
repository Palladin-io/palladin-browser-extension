import type { McpHandoverRequest, McpHandoverStatus } from '../../shared/messaging/mcp-handover';
import { hasVaultManagePermission } from '../capture/permissions';
import type { McpAddFlow } from './add-flow';
import type { McpTarget } from './connections';

const OFFER_LIFETIME_MS = 2 * 60_000;

/** The live top frame of the panel at `panelUrl`, by what the browser says about the sender. */
export function isPanelSender(
  sender: chrome.runtime.MessageSender | undefined, runtimeId: string, currentDocument: (tabId: number) => string | null, panelUrl: string | null,
): boolean {
  if (!panelUrl || sender?.id !== runtimeId || sender.frameId !== 0 || typeof sender.tab?.id !== 'number' || sender.tab.incognito) return false;
  if (!sender.documentId || currentDocument(sender.tab.id) !== sender.documentId || !sender.url) return false;
  try {
    const { origin } = new URL(panelUrl);
    return sender.origin === origin && new URL(sender.url).origin === origin;
  } catch { return false; }
}

export interface McpHandoverDeps {
  flow: Pick<McpAddFlow, 'offer'>;
  unlocked(): boolean;
  accessToken(): Promise<string | null>;
  hasSignInWindow(): boolean;
  now(): number;
}

/** Holds at most one request of the panel until the popup shows it. Nothing is contacted before the member acts there. */
export class McpHandover {
  private target: { entry: McpTarget; until: number } | null = null;
  constructor(private readonly deps: McpHandoverDeps) {}

  clear(): void { this.target = null; }

  async answer(request: McpHandoverRequest): Promise<McpHandoverStatus> {
    const { flow, unlocked, accessToken, hasSignInWindow, now } = this.deps;
    if (!unlocked()) return 'locked';
    if (!hasSignInWindow() || !hasVaultManagePermission(await accessToken())) return 'unavailable';
    if (!unlocked()) return 'locked';
    switch (request.type) {
      case 'status': return 'ready';
      case 'add': return await flow.offer(request.server) ? 'accepted' : 'unavailable';
      case 'open':
        // The same answer for an Entry that does not exist: the page must not be able to probe for one.
        this.target = { entry: { vaultId: request.vaultId, entryId: request.entryId }, until: now() + OFFER_LIFETIME_MS };
        return 'accepted';
    }
  }

  /** The Entry to show, once. */
  take(): McpTarget | null {
    const { target } = this;
    this.target = null;
    return target && this.deps.now() < target.until ? target.entry : null;
  }
}
