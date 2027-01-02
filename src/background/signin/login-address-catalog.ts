import { isLoginAddressFor } from '@shared/security/login-address';
import type { ProfileStorage } from '../vault/sealed-profiles';

export const LOGIN_CATALOG_KEY = 'palladin.login-catalog.v1';
const REFRESH_INTERVAL_MS = 24 * 60 * 60_000;
const RETRY_INTERVAL_MS = 60 * 60_000;
const MAX_ITEMS = 20_000;

export interface CatalogDownload {
  readonly etag: string | null;
  readonly items: readonly unknown[];
}
interface StoredCatalog {
  readonly apiUrl: string;
  readonly etag: string | null;
  readonly checkedAt: number;
  readonly items: readonly (readonly [siteHost: string, loginUrl: string])[];
}

/**
 * The published catalog, the same for every user. Always downloaded whole: asking about one host
 * would tell the server which site the user is on.
 */
export class LoginAddressCatalog {
  private stored: StoredCatalog | null = null;
  private addresses: ReadonlyMap<string, string> = new Map();
  private loading: Promise<void> | null = null;
  private refreshing: Promise<void> | null = null;
  private retryAt = 0;

  constructor(
    private readonly storage: ProfileStorage,
    private readonly apiUrl: () => string,
    /** Null when the server still has the version with this ETag. */
    private readonly download: (etag: string | null) => Promise<CatalogDownload | null>,
    private readonly now: () => number,
  ) {}

  ready(): Promise<void> { return this.loading ??= this.load().catch(() => undefined); }

  /** False until this server's catalog was downloaded once. */
  get available(): boolean { return this.stored?.apiUrl === this.apiUrl(); }

  get(siteHost: string): string | null {
    return this.available ? this.addresses.get(siteHost) ?? null : null;
  }

  refresh(): Promise<void> {
    return this.refreshing ??= this.refreshOnce().finally(() => { this.refreshing = null; });
  }

  private async refreshOnce(): Promise<void> {
    await this.ready();
    const now = this.now(), apiUrl = this.apiUrl(), current = this.available ? this.stored : null;
    if (current && current.checkedAt <= now && now - current.checkedAt < REFRESH_INTERVAL_MS) return;
    if (now < this.retryAt) return;
    this.retryAt = now + RETRY_INTERVAL_MS;
    const downloaded = await this.download(current?.etag ?? null);
    if (this.apiUrl() !== apiUrl || (downloaded === null && current === null)) return;
    const next: StoredCatalog = downloaded === null ? { ...current!, checkedAt: now }
      : { apiUrl, etag: downloaded.etag, checkedAt: now, items: validItems(downloaded.items) };
    this.use(next);
    this.retryAt = 0;
    await this.storage.set({ [LOGIN_CATALOG_KEY]: next });
  }

  private async load(): Promise<void> {
    const raw = (await this.storage.get([LOGIN_CATALOG_KEY]))[LOGIN_CATALOG_KEY] as StoredCatalog | undefined;
    if (raw && Array.isArray(raw.items)) this.use(raw);
  }

  private use(catalog: StoredCatalog): void {
    this.stored = catalog;
    this.addresses = new Map(catalog.items);
  }
}

/** Addresses come from other users, so one bad item is skipped instead of trusted or rejecting the rest. */
function validItems(items: readonly unknown[]): [string, string][] {
  const valid = new Map<string, string>();
  for (const item of items.slice(0, MAX_ITEMS)) {
    if (typeof item !== 'object' || item === null || !('siteHost' in item) || !('loginUrl' in item)) continue;
    const { siteHost, loginUrl } = item;
    if (typeof siteHost === 'string' && typeof loginUrl === 'string' && !valid.has(siteHost)
      && isLoginAddressFor(siteHost, loginUrl)) valid.set(siteHost, loginUrl);
  }
  return [...valid];
}
