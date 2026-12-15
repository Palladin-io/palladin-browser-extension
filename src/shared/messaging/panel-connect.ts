/** Private extension-page channel between the onboarding page and the worker; carries no key or token. */
export const PANEL_CONNECT_UI_PORT = "palladin.panel-connect.ui.v1";

export type PanelConnectView =
  | Readonly<{ phase: "idle" | "connecting" | "unavailable" | "failed" }>
  | Readonly<{ phase: "connected"; email: string }>;

export type PanelConnectUiCommand = Readonly<{ type: "start" | "retry" | "disconnect" }>;

export type PanelConnectUiEvent =
  | Readonly<{ type: "state"; view: PanelConnectView }>
  | Readonly<{ type: "disconnected"; ok: boolean }>;

export function isPanelConnectUiCommand(value: unknown): value is PanelConnectUiCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 1 && (row.type === "start" || row.type === "retry" || row.type === "disconnect");
}

export function isPanelConnectUiEvent(value: unknown): value is PanelConnectUiEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.type === "disconnected") return typeof row.ok === "boolean";
  if (row.type !== "state" || !row.view || typeof row.view !== "object") return false;
  const view = row.view as Record<string, unknown>;
  if (view.phase === "connected") return typeof view.email === "string";
  return view.phase === "idle" || view.phase === "connecting" || view.phase === "unavailable" || view.phase === "failed";
}
