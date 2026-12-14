import { EXTENSION_CONNECT_PROTOCOL } from "@palladin/crypto";

export const EXTENSION_CONNECT_PORT = EXTENSION_CONNECT_PROTOCOL;

export interface ExtensionConnectBrowser {
  readonly extensionId: string;
  getTab(tabId: number): Promise<chrome.tabs.Tab>;
  getFrame(tabId: number): Promise<chrome.webNavigation.GetFrameResultDetails | null | undefined>;
}

/** Only browser-authored sender fields that a Web page cannot choose. */
export function isTopFrameWebSender(port: chrome.runtime.Port): boolean {
  const sender = port.sender;
  return port.name === EXTENSION_CONNECT_PORT && !!sender && sender.id === undefined
    && sender.nativeApplication === undefined && sender.frameId === 0 && sender.documentLifecycle === "active"
    && Number.isSafeInteger(sender.tab?.id) && sender.tab!.id! >= 0 && sender.tab?.incognito === false
    && typeof sender.documentId === "string" && sender.documentId.length > 0 && sender.documentId.length <= 128
    && typeof sender.origin === "string" && typeof sender.url === "string";
}

/** A Port from the top document of the configured panel origin, bound to that document. */
export class PanelRoute {
  private closed = false;

  private constructor(private readonly port: chrome.runtime.Port, readonly tabId: number,
    readonly documentId: string, readonly senderOrigin: string, private readonly browser: ExtensionConnectBrowser) {}

  static accept(port: chrome.runtime.Port, webOrigin: string, browser: ExtensionConnectBrowser): PanelRoute | null {
    if (!isTopFrameWebSender(port)) return null;
    const sender = port.sender!;
    if (sender.origin !== webOrigin || originOf(sender.url!) !== webOrigin) return null;
    return new PanelRoute(port, sender.tab!.id!, sender.documentId!, sender.origin, browser);
  }

  get isClosed(): boolean { return this.closed; }

  assertOpen(): void {
    if (this.closed) throw new Error("Extension connect route closed");
  }

  /** Query the CURRENT top frame of the tab: navigation, bfcache or tab replacement retires the route. */
  async verifyCurrent(): Promise<void> {
    this.assertOpen();
    try {
      const [tab, frame] = await Promise.all([this.browser.getTab(this.tabId), this.browser.getFrame(this.tabId)]);
      this.assertOpen();
      if (tab.id !== this.tabId || tab.incognito !== false || tab.discarded
        || (tab as chrome.tabs.Tab & { frozen?: boolean }).frozen || typeof tab.pendingUrl === "string"
        || !frame || frame.documentId !== this.documentId || frame.documentLifecycle !== "active"
        || frame.frameType !== "outermost_frame" || frame.parentFrameId !== -1 || frame.errorOccurred
        || originOf(frame.url) !== this.senderOrigin) {
        throw new Error("Extension connect document changed");
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  post(message: unknown): void {
    this.assertOpen();
    this.port.postMessage(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.port.disconnect(); } catch { /* already disconnected */ }
  }
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.username || parsed.password ? null : parsed.origin;
  } catch {
    return null;
  }
}
