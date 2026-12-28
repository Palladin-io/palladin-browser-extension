import type { ShareSaveReview, ShareSnapshot } from '../../shared/messaging/share-save';
import { sharedCopySecret } from '../vault/shared-copy';

export interface ShareSource {
  readonly tabId: number;
  readonly documentId: string;
  readonly url: string;
  readonly webOrigin: string;
  readonly apiUrl: string;
}

export interface ShareSaveDeps {
  now(): number;
  keys(): object | null;
  userId(): Promise<string | null>;
  apiUrl(): string;
  currentSource(source: ShareSource): Promise<boolean>;
  onExpired(source: ShareSource): void;
  vaults(): Promise<readonly { id: string; name: string }[]>;
  canManage(): Promise<boolean>;
  save(snapshot: ShareSnapshot, vaultId: string, assertCurrent: () => Promise<void>, onRequest: () => void): Promise<boolean>;
}

/** Bound to the browser document that prepared the handoff; the page request ID alone is page-observable. */
export interface ShareTarget { readonly tabId: number; readonly documentId: string; readonly url: string }

interface PendingShare {
  readonly pageRequestId: string;
  readonly source: ShareSource;
  readonly snapshot: ShareSnapshot;
  readonly keys: object;
  readonly userId: string;
  readonly preparedAt: number;
}

export class ShareSaveCoordinator {
  private pending: PendingShare | null = null;
  private lastOutcome: { source: ShareSource; requestId: string; status: 'cancelled' | 'saved'; at: number } | null = null;
  private committing = false;
  private readonly preparing = new Set<string>();
  /** A window closed while its save was in flight; a failed save then ends as cancelled instead of waiting for a retry. */
  private cancelAfterCommit: PendingShare | null = null;
  private expiry: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly deps: ShareSaveDeps) {}

  clear(): void {
    this.pending = null;
    if (this.expiry !== null) clearTimeout(this.expiry);
    this.expiry = null;
  }
  private remember(status: 'cancelled' | 'saved', value: PendingShare): void {
    this.lastOutcome = { source: value.source, requestId: value.pageRequestId, status, at: this.deps.now() };
  }
  async reconcile(source: ShareSource, requestId: string): Promise<'pending' | 'cancelled' | 'saved' | 'unknown'> {
    if (source.apiUrl !== this.deps.apiUrl() || !await this.deps.currentSource(source)) return 'unknown';
    const sameSource = (other: ShareSource) => other.tabId === source.tabId && other.documentId === source.documentId
      && other.url === source.url && other.webOrigin === source.webOrigin && other.apiUrl === source.apiUrl;
    if (this.pending?.pageRequestId === requestId && sameSource(this.pending.source)) {
      try { this.assertCurrent(this.pending); return 'pending'; }
      catch { /* An expired or invalid confirmation is not pending. */ }
    }
    const result = this.lastOutcome;
    return result && result.requestId === requestId && sameSource(result.source)
      && this.deps.now() >= result.at && this.deps.now() - result.at <= 900_000 ? result.status : 'unknown';
  }
  clearTab(tabId: number): boolean {
    if (this.pending?.source.tabId !== tabId) return false;
    this.clear();
    return true;
  }
  clearDocument(tabId: number, documentId: string): boolean {
    if (this.pending?.source.tabId !== tabId || this.pending.source.documentId !== documentId) return false;
    this.clear();
    return true;
  }
  clearReplacedDocument(tabId: number, documentId: string): boolean {
    if (this.pending?.source.tabId !== tabId || this.pending.source.documentId === documentId) return false;
    this.clear();
    return true;
  }

  async status(source: ShareSource): Promise<'unavailable' | 'locked' | 'ready'> {
    if (!await this.deps.currentSource(source) || source.apiUrl !== this.deps.apiUrl()) return 'unavailable';
    if (!this.deps.keys() || !await this.deps.userId()) return 'locked';
    return await this.deps.canManage() ? 'ready' : 'unavailable';
  }

  async prepare(source: ShareSource, snapshot: ShareSnapshot, pageRequestId: string = crypto.randomUUID()): Promise<'unavailable' | 'locked' | 'pending'> {
    // An open save window is bound to the request ID; a reused ID, also one still being prepared,
    // must not swap the Entry under it.
    if (this.committing || this.pending?.pageRequestId === pageRequestId || this.preparing.has(pageRequestId)) return 'unavailable';
    this.preparing.add(pageRequestId);
    try { return await this.install(source, snapshot, pageRequestId); }
    finally { this.preparing.delete(pageRequestId); }
  }

  private async install(source: ShareSource, snapshot: ShareSnapshot, pageRequestId: string): Promise<'unavailable' | 'locked' | 'pending'> {
    const status = await this.status(source);
    if (status !== 'ready') return status;
    if (new TextEncoder().encode(JSON.stringify(snapshot)).byteLength > 262_144) return 'unavailable';
    // Validate all fields before retaining any page plaintext. The canonical
    // conversion also rejects unsupported fields such as a key URL.
    try { sharedCopySecret(snapshot); } catch { return 'unavailable'; }
    if ((await this.deps.vaults()).length === 0) return 'unavailable';
    const keys = this.deps.keys();
    const userId = await this.deps.userId();
    if (!keys || !userId || !await this.deps.currentSource(source)) return 'unavailable';
    // Do not discard an existing confirmation when a replacement is rejected.
    if (this.committing || this.pending?.pageRequestId === pageRequestId) return 'unavailable';
    this.clear();
    this.pending = { pageRequestId, source, snapshot, keys, userId, preparedAt: this.deps.now() };
    const prepared = this.pending;
    this.expiry = setTimeout(() => {
      if (this.pending !== prepared) return;
      if (!this.committing) this.remember('cancelled', prepared);
      this.clear();
      this.deps.onExpired(prepared.source);
    }, 120_000);
    return 'pending';
  }

  private assertCurrent(value: PendingShare): void {
    const expired = this.deps.now() - value.preparedAt > 120_000;
    const wasCurrent = this.pending === value;
    if (!wasCurrent || expired
      || this.deps.now() < value.preparedAt || this.deps.keys() !== value.keys
      || this.deps.apiUrl() !== value.source.apiUrl) {
      this.clear();
      if (expired && wasCurrent && !this.committing) this.remember('cancelled', value);
      if (expired && wasCurrent) this.deps.onExpired(value.source);
      throw new Error('Share handoff is no longer current');
    }
  }

  private async assertLive(value: PendingShare): Promise<void> {
    this.assertCurrent(value);
    if (await this.deps.userId() !== value.userId || !await this.deps.currentSource(value.source)
      || !await this.deps.canManage()) {
      this.clear();
      throw new Error('Share handoff is no longer current');
    }
    this.assertCurrent(value);
  }

  private find(requestId: string, target: ShareTarget): PendingShare | null {
    const value = this.pending;
    return value && value.pageRequestId === requestId && value.source.tabId === target.tabId
      && value.source.documentId === target.documentId && value.source.url === target.url ? value : null;
  }

  matches(requestId: string, target: ShareTarget): boolean {
    const value = this.find(requestId, target);
    if (!value) return false;
    try { this.assertCurrent(value); return true; } catch { return false; }
  }

  async view(requestId: string, target: ShareTarget): Promise<ShareSaveReview | null> {
    const value = this.find(requestId, target);
    if (!value) return null;
    try {
      this.assertCurrent(value);
      if (await this.deps.userId() !== value.userId || !await this.deps.currentSource(value.source)) {
        this.clear(); return null;
      }
      const vaults = await this.deps.vaults();
      this.assertCurrent(value);
      const account = shareAccount(value.snapshot);
      return { title: value.snapshot.title, entryType: value.snapshot.entryType, ...(account ? { account } : {}), vaults };
    } catch { this.clear(); return null; }
  }

  cancel(requestId: string, target: ShareTarget): void {
    const value = this.find(requestId, target);
    if (!value) return;
    if (this.committing) { this.cancelAfterCommit = value; return; }
    this.remember('cancelled', value);
    this.clear();
  }

  /**
   * A save refused before its create request keeps the handoff until its deadline so the user can retry.
   * One that failed after the request may already be stored: it is discarded unresolved (`unknown`), so
   * neither a retry nor the page's web fallback can create a second copy.
   */
  async confirm(requestId: string, target: ShareTarget, vaultId: string,
    authorized: () => Promise<boolean> = async () => true): Promise<'saved' | 'failed'> {
    const value = this.find(requestId, target);
    if (!value || this.committing) return 'failed';
    this.committing = true;
    let saved = false;
    let requested = false;
    try {
      await this.assertLive(value);
      const vaults = await this.deps.vaults();
      if (!vaults.some(vault => vault.id === vaultId)) return 'failed';
      this.assertCurrent(value);
      const assertCurrent = async () => {
        await this.assertLive(value);
        if (!await authorized()) throw new Error('Share review is no longer authorized');
      };
      saved = await this.deps.save(value.snapshot, vaultId, assertCurrent, () => { requested = true; });
      if (!saved) return 'failed';
      this.remember('saved', value);
      if (this.pending === value) this.clear();
      return 'saved';
    } catch {
      if (requested && this.pending === value) this.clear();
      return 'failed';
    } finally {
      this.committing = false;
      if (!saved && this.cancelAfterCommit === value && this.pending === value) {
        this.remember('cancelled', value);
        this.clear();
      }
      this.cancelAfterCommit = null;
    }
  }
}

/** The account name is the only field shown besides the title; it is never a secret value. */
function shareAccount(snapshot: ShareSnapshot): string | undefined {
  const id = snapshot.entryType === 'passkey' ? 'passkey.username' : snapshot.entryType === 'credential' ? 'credential.username' : null;
  const value = id ? snapshot.fields.find(field => field.id === id)?.value.trim() : undefined;
  return value || undefined;
}
