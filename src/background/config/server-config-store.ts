import { parseConnection, type Connection, type ConnectionsState } from "../../shared/config/connection";
import { normalizeServerUrl } from "@shared/config/server";

export const CONNECTIONS_CONFIG_KEY = "palladin.server.connections.v1";

export const SERVER_CONFIG_KEY = "palladin.server.apiUrl";

/** Value-free: the only API origin used before another server was added, or null when that is uncertain. */
export const UNBOUND_SECRET_ORIGIN_KEY = "palladin.server.unbound-secret-origin.v1";

export interface LocalStorageArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export class ServerConfigStore {
  private currentApiUrl: string;
  private initialized = false;
  private state: ConnectionsState = { connections: [], activeApiUrl: null };

  private connectionsReadable = false;
  private soleOrigin: string | null = null;
  private readonly packagedApiUrl: string;
  private readonly packagedState: ConnectionsState | null;

  /** Saved connections or, while the user has saved none, the reviewed pair packaged with this build. */
  get connections(): ConnectionsState {
    return this.packagedState && this.connectionsReadable && this.state.connections.length === 0
      && this.currentApiUrl === this.packagedState.activeApiUrl ? this.packagedState : this.state;
  }
  get activeConnection(): Connection | undefined {
    const { connections, activeApiUrl } = this.connections;
    return connections.find(item => item.apiUrl === activeApiUrl);
  }
  get sharedUnlockEnvironments() {
    const active = this.activeConnection;
    return active?.sharedUnlockEnabled ? [{ apiUrl: active.apiUrl, webOrigin: new URL(active.webUrl).origin }] : [];
  }

  /**
   * The server every Secret Key record written before origins were kept must belong
   * to, or null when it is uncertain. Connections are never deleted, so this browser
   * used one origin only if the packaged server and all saved ones share it.
   */
  get unboundSecretOrigin(): string | null { return this.soleOrigin; }

  constructor(
    private readonly storage: LocalStorageArea,
    fallbackApiUrl: string,
    packagedWebUrl?: string,
  ) {
    const normalized = normalizeServerUrl(fallbackApiUrl);
    if (normalized === null) throw new Error("Invalid packaged server URL");
    this.currentApiUrl = normalized;
    this.packagedApiUrl = normalized;
    // An HTTP address yields no packaged connection: it always needs the user's own consent.
    const packaged = packagedWebUrl === undefined ? null : parseConnection({ name: packagedWebUrl.slice(0, 80),
      apiUrl: normalized, webUrl: packagedWebUrl, sharedUnlockEnabled: true, allowHttp: false });
    this.packagedState = packaged && Object.freeze({ connections: Object.freeze([packaged]), activeApiUrl: packaged.apiUrl });
  }

  get networkApiUrl(): string {
    this.assertNetworkAllowed();
    return this.currentApiUrl;
  }

  assertNetworkAllowed(): void {
    if (this.currentApiUrl.startsWith('http:') && this.activeConnection?.allowHttp !== true) {
      throw new Error('HTTP requires consent for the active connection');
    }
  }

  get apiUrl(): string {
    return this.currentApiUrl;
  }

  async initialize(): Promise<string> {
    if (this.initialized) return this.currentApiUrl;
    const stored = await this.storage.get(SERVER_CONFIG_KEY);
    const candidate = stored[SERVER_CONFIG_KEY];
    const normalized = typeof candidate === "string" ? normalizeServerUrl(candidate) : null;
    if (normalized !== null) {
      this.currentApiUrl = normalized;
    } else if (candidate !== undefined) {
      await this.storage.set({ [UNBOUND_SECRET_ORIGIN_KEY]: null });
      await this.storage.remove(SERVER_CONFIG_KEY);
    }
    const connections = await this.storage.get(CONNECTIONS_CONFIG_KEY);
    const parsed = parseState(connections[CONNECTIONS_CONFIG_KEY]);
    // Unreadable metadata may have held an explicit OFF, so it does not fall back to the packaged pair.
    this.connectionsReadable = parsed !== null || connections[CONNECTIONS_CONFIG_KEY] === undefined;
    if (parsed) {
      this.state = parsed;
      if (this.activeConnection) this.currentApiUrl = this.activeConnection.apiUrl;
    }
    const recorded = (await this.storage.get(UNBOUND_SECRET_ORIGIN_KEY))[UNBOUND_SECRET_ORIGIN_KEY];
    if (recorded !== undefined) {
      this.soleOrigin = typeof recorded === "string" ? recorded : null;
    } else if (candidate === undefined && this.connectionsReadable) {
      // A saved server address replaced an earlier one, so its presence alone hides a server.
      const origins = new Set([this.packagedApiUrl, ...this.state.connections.map(item => item.apiUrl)].map(url => new URL(url).origin));
      if (origins.size === 1) this.soleOrigin = [...origins][0]!;
    }
    this.initialized = true;
    return this.currentApiUrl;
  }

  async save(apiUrl: string): Promise<string> {
    const normalized = normalizeServerUrl(apiUrl);
    if (normalized === null) throw new Error("Invalid server URL");
    await this.initialize();
    await this.storage.set({ [SERVER_CONFIG_KEY]: normalized, [CONNECTIONS_CONFIG_KEY]: { ...this.state, activeApiUrl: null },
      [UNBOUND_SECRET_ORIGIN_KEY]: this.soleOrigin });
    this.state = { ...this.state, activeApiUrl: null };
    this.currentApiUrl = normalized;
    this.initialized = true;
    return normalized;
  }

  async saveConnection(input: Connection): Promise<ConnectionsState> {
    const connection = parseConnection(input);
    if (!connection) throw new Error("Invalid connection");
    await this.initialize();
    const existing = this.state.connections.filter(item => item.apiUrl !== connection.apiUrl);
    if (existing.length >= 16) throw new Error("Too many connections");
    return this.commitConnections({ connections: [...existing, connection], activeApiUrl: connection.apiUrl });
  }

  async activateConnection(apiUrl: string): Promise<ConnectionsState> {
    await this.initialize();
    if (!this.state.connections.some(item => item.apiUrl === apiUrl)) throw new Error("Unknown connection");
    return this.commitConnections({ ...this.state, activeApiUrl: apiUrl });
  }

  /** Every server change also records {@link unboundSecretOrigin}, because it removes the evidence. */
  private async commitConnections(state: ConnectionsState): Promise<ConnectionsState> {
    await this.storage.set({ [CONNECTIONS_CONFIG_KEY]: state, [UNBOUND_SECRET_ORIGIN_KEY]: this.soleOrigin });
    this.state = Object.freeze({ ...state, connections: Object.freeze([...state.connections]) });
    this.currentApiUrl = this.activeConnection!.apiUrl;
    return this.state;
  }

}

function parseState(value: unknown): ConnectionsState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(',') !== 'activeApiUrl,connections' || !Array.isArray(row.connections) || row.connections.length > 16) return null;
  const connections = row.connections.map(parseConnection);
  if (connections.some(item => !item) || new Set(connections.map(item => item!.apiUrl)).size !== connections.length
    || (row.activeApiUrl !== null && !connections.some(item => item!.apiUrl === row.activeApiUrl))) return null;
  return Object.freeze({ connections: Object.freeze(connections as Connection[]), activeApiUrl: row.activeApiUrl as string | null });
}
