export type PanelConnection =
  | Readonly<{ status: "connected"; email: string }>
  | Readonly<{ status: "panel-unavailable" }>;

export interface PanelConnectClient {
  connect(): Promise<PanelConnection>;
  disconnect(): Promise<void>;
  onPanelAvailable(listener: () => void): () => void;
}

export function createPanelConnectClient(): PanelConnectClient {
  throw new Error("Panel connect is not implemented in this design revision");
}
