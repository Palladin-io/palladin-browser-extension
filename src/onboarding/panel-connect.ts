import {
  isPanelConnectUiEvent,
  PANEL_CONNECT_UI_PORT,
  type PanelConnectUiCommand,
  type PanelConnectView,
} from "../shared/messaging/panel-connect";

export type { PanelConnectView };

/** The worker owns the connection; this page only completes the tutorial and renders its state. */
export interface PanelConnectClient {
  subscribe(listener: (view: PanelConnectView) => void): () => void;
  retry(): void;
  /** "Not my account". */
  disconnect(): Promise<boolean>;
}

type ConnectPort = Pick<chrome.runtime.Port, "postMessage" | "disconnect" | "onMessage" | "onDisconnect">;

export function createPanelConnectClient(
  connect: () => ConnectPort = () => chrome.runtime.connect({ name: PANEL_CONNECT_UI_PORT }),
): PanelConnectClient {
  let port: ConnectPort | null = null;
  let stopped = true;
  let listener: ((view: PanelConnectView) => void) | null = null;
  const pending = new Set<(ok: boolean) => void>();

  const send = (command: PanelConnectUiCommand) => { try { port?.postMessage(command); } catch { /* reconnecting */ } };
  const open = () => {
    const current = connect();
    port = current;
    current.onMessage.addListener((raw: unknown) => {
      if (!isPanelConnectUiEvent(raw)) return;
      if (raw.type === "state") listener?.(raw.view);
      else for (const resolve of [...pending]) { pending.delete(resolve); resolve(raw.ok); }
    });
    // A worker restart drops the Port; reconnect while this page shows the screen.
    current.onDisconnect.addListener(() => {
      if (port === current) port = null;
      for (const resolve of [...pending]) { pending.delete(resolve); resolve(false); }
      if (!stopped) setTimeout(() => { if (!stopped && port === null) open(); }, 500);
    });
    current.postMessage({ type: "start" } satisfies PanelConnectUiCommand);
  };

  return {
    subscribe(next) {
      listener = next;
      stopped = false;
      open();
      return () => {
        stopped = true;
        listener = null;
        const current = port;
        port = null;
        try { current?.disconnect(); } catch { /* gone */ }
      };
    },
    retry() { send({ type: "retry" }); },
    disconnect() {
      if (!port) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        pending.add(resolve);
        send({ type: "disconnect" });
      });
    },
  };
}
