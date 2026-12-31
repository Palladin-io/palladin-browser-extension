import { captureDocumentKey, captureTopDocumentKey } from './document-identity';
import { cardNetwork } from '@shared/card-network';
import type { CaptureNoticeIdentity } from '@shared/messaging/capture-notice';
import { Protocol2MutationConflictError } from '../vault/protocol2/client';
import { registrableDomain } from '@shared/security/domain';
import { maskIban } from '@shared/iban';
import type { SecretCandidate } from '@shared/messaging/secret-capture';
import type { ManualEntrySaveInput, ManualEntrySaveResult } from '../vault/protocol2/service';

export interface SecretCaptureSource {
  tabId: number; frameId: number; browserDocumentId?: string; topDocumentId?: string; legacyRouteId?: string; legacyTopRouteId?: string;
  documentId: string; url: string;
}
export interface SecretCaptureVault { id: string; name: string; isDefault: boolean }
export type CardReviewEntry = Extract<ManualEntrySaveInput, { entryType: 'creditCard' }>;
export interface SecretCardTarget { id: string; vaultId: string; revision: string; name: string; vaultName: string; entry: CardReviewEntry }
interface CaptureSession { profileId: string; generation: number; unlocked: boolean }
interface Pending {
  id: string; candidate: SecretCandidate; source: SecretCaptureSource; session: CaptureSession;
  expires: number; busy: boolean; dismissed?: boolean; reviewed?: boolean; icon?: string; iconResolved?: boolean; cardTargets?: readonly SecretCardTarget[];
}
interface Deps {
  now?(): number;
  session(): Promise<CaptureSession | null>;
  current(source: SecretCaptureSource): Promise<boolean>;
  activeTabId(): Promise<number | null>;
  muted(profileId: string, site: string): Promise<boolean>;
  mute(profileId: string, site: string): Promise<void>;
  vaults(): Promise<readonly SecretCaptureVault[]>;
  resolveIcon?(candidate: SecretCandidate, origin: string): Promise<string | undefined>;
  cardTargets?(cardNumber: string): Promise<readonly SecretCardTarget[]>;
  update?(target: SecretCardTarget, entry: CardReviewEntry, capturedPan: string, authorized: () => Promise<boolean>): Promise<ManualEntrySaveResult>;
  duplicate(entry: ManualEntrySaveInput, vaultId: string): Promise<boolean>;
  save(entry: ManualEntrySaveInput, vaultId: string, authorized: () => Promise<boolean>, current: () => boolean): Promise<ManualEntrySaveResult>;
}
export type SecretCaptureResult =
  | { status: 'accepted'; id: string; notice: CaptureNoticeIdentity }
  | { status: 'review'; id: string; icon?: string; candidate: SecretCandidate; origin: string; vaults: readonly SecretCaptureVault[]; cardTargets?: readonly SecretCardTarget[] }
  | { status: 'saved'; entryId?: string; vaultId?: string }
  | { status: 'empty' | 'stale' | 'expired' | 'locked' | 'muted' | 'full' | 'busy' | 'error' | 'review-required' | 'duplicate' | 'dismissed' };

export class SecretCaptureCoordinator {
  private readonly pending = new Map<string, Pending>();
  /** Opaque IDs of reviews that timed out, so a late save can say why it failed. */
  private readonly expired = new Set<string>();
  private generation = 0;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly tabEpochs = new Map<number, symbol>();
  private readonly now: () => number;
  constructor(private readonly deps: Deps) { this.now = deps.now ?? Date.now; }
  clear(): void {
    this.generation++; this.pending.clear(); this.expired.clear(); this.tabEpochs.clear();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
  private remove(id: string): void {
    this.pending.delete(id); clearTimeout(this.timers.get(id)); this.timers.delete(id);
  }
  clearTab(tabId: number): string[] {
    this.tabEpochs.set(tabId, Symbol());
    const ids = [...this.pending.values()].filter(item => item.source.tabId === tabId).map(item => item.id);
    for (const id of ids) this.remove(id);
    return ids;
  }
  disconnected(tabId: number, documentId: string): string[] {
    this.tabEpochs.set(tabId, Symbol());
    const ids = [...this.pending.values()].filter(item => item.source.tabId === tabId
      && (captureDocumentKey(item.source) === documentId || captureTopDocumentKey(item.source) === documentId)).map(item => item.id);
    for (const id of ids) this.remove(id);
    return ids;
  }
  removedTab(tabId: number): string[] {
    const ids = this.clearTab(tabId); this.tabEpochs.delete(tabId);
    return ids;
  }
  private prune(): void {
    for (const item of this.pending.values()) if (item.expires <= this.now()) this.expire(item.id);
  }
  /** Remembers why a capture disappeared, so a late save says it timed out rather than that the page changed. */
  private expire(id: string): void {
    this.remove(id); this.expired.add(id);
    if (this.expired.size > 50) this.expired.delete(this.expired.values().next().value!);
  }
  private async authorized(item: Pending, generation: number, active = false): Promise<boolean> {
    const session = await this.deps.session();
    if (!session?.unlocked || session.profileId !== item.session.profileId || session.generation !== item.session.generation) return false;
    if (await this.deps.muted(item.session.profileId, registrableDomain(item.source.url) ?? new URL(item.source.url).hostname)) return false;
    if (active && await this.deps.activeTabId() !== item.source.tabId || !await this.deps.current(item.source)) return false;
    return this.generation === generation && this.pending.get(item.id) === item && item.expires > this.now() && !item.dismissed;
  }
  async observe(candidate: SecretCandidate, source: SecretCaptureSource): Promise<SecretCaptureResult> {
    this.prune(); const generation = this.generation; const tabEpoch = this.tabEpochs.get(source.tabId) ?? Symbol();
    this.tabEpochs.set(source.tabId, tabEpoch);
    const session = await this.deps.session();
    if (!session?.unlocked) return { status: 'locked' };
    if (!await this.deps.current(source)) return { status: 'stale' };
    if (await this.deps.muted(session.profileId, registrableDomain(source.url) ?? new URL(source.url).hostname)) return { status: 'muted' };
    if (!await this.deps.current(source)) return { status: 'stale' };
    const after = await this.deps.session();
    if (generation !== this.generation || this.tabEpochs.get(source.tabId) !== tabEpoch || !after?.unlocked || session.generation !== after.generation || session.profileId !== after.profileId) return { status: 'stale' };
    const existing = [...this.pending.values()].find(item => item.source.tabId === source.tabId
      && captureDocumentKey(item.source) === captureDocumentKey(source) && item.source.documentId === source.documentId
      && (candidate.kind === 'card' && item.candidate.kind === 'card' && candidate.scopeId !== undefined
        ? item.candidate.scopeId === candidate.scopeId && item.candidate.cardNumber === candidate.cardNumber
        : candidate.kind === 'bankAccount' && item.candidate.kind === 'bankAccount' ? item.candidate.iban === candidate.iban
        : JSON.stringify(item.candidate) === JSON.stringify(candidate)));
    if (existing && !existing.reviewed && !existing.dismissed) existing.candidate = { ...candidate };
    if (existing) return existing.dismissed ? { status: 'muted' } : { status: 'accepted', id: existing.id, notice: this.notice(existing) };
    if (this.pending.size >= 8) return { status: 'full' };
    const item: Pending = { id: crypto.randomUUID(), candidate: { ...candidate }, source: { ...source }, session,
      expires: this.now() + 180_000, busy: false };
    this.pending.set(item.id, item);
    this.timers.set(item.id, setTimeout(() => this.expire(item.id), 180_000));
    return { status: 'accepted', id: item.id, notice: this.notice(item) };
  }
  async contentStatus(source: SecretCaptureSource, dismissId?: string, mute = false): Promise<SecretCaptureResult> {
    this.prune();
    if (!(await this.deps.session())?.unlocked) return { status: 'locked' };
    for (const item of this.pending.values()) {
      if (item.dismissed || dismissId !== undefined && item.id !== dismissId) continue;
      const originalFrame = captureDocumentKey(item.source) === captureDocumentKey(source) && item.source.documentId === source.documentId;
      const topFrame = source.frameId === 0 && captureDocumentKey(source) === captureTopDocumentKey(source) && captureTopDocumentKey(source) === captureTopDocumentKey(item.source);
      if (item.source.tabId !== source.tabId || !originalFrame && !topFrame) continue;
      if (!await this.authorized(item, this.generation)) return { status: 'stale' };
      if (dismissId === item.id) return this.dismiss(item.id, mute);
      return { status: 'accepted', id: item.id, notice: this.notice(item) };
    }
    return { status: 'empty' };
  }
  private notice(item: Pending): CaptureNoticeIdentity {
    const site = new URL(item.source.url).hostname;
    if (item.candidate.kind === 'key') return { kind: 'key', site, name: site, detail: '' };
    if (item.candidate.kind === 'bankAccount') return { kind: 'bankAccount', site, name: '', detail: maskIban(item.candidate.iban) };
    const brand = cardNetwork(item.candidate.cardNumber);
    return { kind: 'card', site, name: brand ?? '', detail: `•••• ${item.candidate.cardNumber.slice(-4)}`, ...(brand ? { cardBrand: brand } : {}) };
  }
  async matchesSource(id: string, source: SecretCaptureSource): Promise<boolean> {
    const item = this.pending.get(id);
    // The review belongs to the top document; a captured child retains its own independently revalidated source.
    return !!item && source.frameId === 0 && captureDocumentKey(source) === captureTopDocumentKey(source)
      && item.source.tabId === source.tabId && captureTopDocumentKey(item.source) === captureTopDocumentKey(source)
      && (item.source.frameId !== 0 || item.source.documentId === source.documentId && item.source.url === source.url)
      && await this.authorized(item, this.generation, true);
  }
  review(): Promise<SecretCaptureResult> { return this.readReview(); }
  beginReview(id: string): Promise<SecretCaptureResult> { return this.readReview(id); }
  private async readReview(selectedId?: string): Promise<SecretCaptureResult> {
    this.prune(); const generation = this.generation; const tab = await this.deps.activeTabId();
    for (const item of this.pending.values()) {
      if (item.dismissed || item.source.tabId !== tab || selectedId !== undefined && item.id !== selectedId) continue;
      if (!await this.authorized(item, generation, true)) { this.remove(item.id); continue; }
      try {
        const vaults = await this.deps.vaults();
        if (!await this.authorized(item, generation, true)) return { status: 'stale' };
        const cardTargets = item.candidate.kind === 'card' && this.deps.cardTargets
          ? item.cardTargets ?? await this.deps.cardTargets(item.candidate.cardNumber) : undefined;
        if (!await this.authorized(item, generation, true)) return { status: 'stale' };
        if (!item.iconResolved) {
          const icon = await this.deps.resolveIcon?.(item.candidate, new URL(item.source.url).origin).catch(() => undefined);
          if (!await this.authorized(item, generation, true)) return { status: 'stale' };
          if (icon) item.icon = icon;
          item.iconResolved = true;
        }
        if (cardTargets) item.cardTargets = cardTargets;
        if (selectedId !== undefined) item.reviewed = true;
        return { status: 'review', id: item.id, candidate: { ...item.candidate }, origin: new URL(item.source.url).origin, vaults, ...(item.icon ? { icon: item.icon } : {}), ...(cardTargets ? { cardTargets } : {}) };
      } catch { return { status: 'error' }; }
    }
    return { status: 'empty' };
  }
  async dismiss(id: string, mute = false, operationAuthorized: () => Promise<boolean> = async () => true): Promise<SecretCaptureResult> {
    const item = this.pending.get(id);
    if (mute) {
      if (!item || !await operationAuthorized() || !await this.authorized(item, this.generation, true)
        || !await this.sameSession(item) || !await operationAuthorized()) return { status: 'stale' };
      await this.deps.mute(item.session.profileId, registrableDomain(item.source.url) ?? new URL(item.source.url).hostname);
    }
    if (item) item.dismissed = true;
    return { status: 'dismissed' };
  }
  private async sameSession(item: Pending): Promise<boolean> {
    const session = await this.deps.session();
    return !!session?.unlocked && session.profileId === item.session.profileId && session.generation === item.session.generation;
  }
  async update(id: string, targetId: string, entry: CardReviewEntry, operationAuthorized: () => Promise<boolean> = async () => true): Promise<SecretCaptureResult> {
    this.prune(); const item = this.pending.get(id); const generation = this.generation;
    if (!item || item.dismissed || !item.reviewed || item.candidate.kind !== 'card' || !this.deps.update) return { status: 'stale' };
    if (item.busy) return { status: 'busy' };
    const target = item.cardTargets?.find(target => target.id === targetId);
    if (!target || entry.cardNumber.replace(/[ -]/g, '') !== item.candidate.cardNumber) return { status: 'stale' };
    item.busy = true; const authorized = async () => await operationAuthorized() && await this.authorized(item, generation, true);
    try {
      if (!await authorized() || !(await this.deps.vaults()).some(vault => vault.id === target.vaultId)) return { status: 'stale' };
      const result = await this.deps.update(target, entry, item.candidate.cardNumber, authorized);
      if (result.status !== 'saved') {
        if (!await authorized()) return { status: 'stale' };
        delete item.cardTargets; item.reviewed = false; return { status: 'review-required' };
      }
      item.dismissed = true; return { status: 'saved', entryId: target.id, vaultId: target.vaultId };
    } catch (error) {
      if (!await authorized()) return { status: 'stale' };
      if (error instanceof Protocol2MutationConflictError) {
        delete item.cardTargets; item.reviewed = false; return { status: 'review-required' };
      }
      return { status: 'error' };
    }
    finally { item.busy = false; }
  }
  /** Why an operation on this capture was refused; never carries capture contents. */
  async refusal(id: string): Promise<SecretCaptureResult> {
    this.prune();
    if (!(await this.deps.session())?.unlocked) return { status: 'locked' };
    return { status: !this.pending.has(id) && this.expired.has(id) ? 'expired' : 'stale' };
  }
  async save(id: string, vaultId: string, entry: ManualEntrySaveInput, operationAuthorized: () => Promise<boolean> = async () => true): Promise<SecretCaptureResult> {
    this.prune(); const item = this.pending.get(id); const generation = this.generation;
    if (!item) return this.refusal(id);
    if (item.dismissed) return { status: 'stale' };
    if (item.busy) return { status: 'busy' };
    item.busy = true;
    const authorized = async () => await operationAuthorized() && await this.authorized(item, generation, true);
    // Tell the user why nothing was saved: the review timed out, Palladin locked, or the page changed.
    const lost = async (): Promise<SecretCaptureResult> => ({ status: item.expires <= this.now() ? 'expired' : (await this.deps.session())?.unlocked ? 'stale' : 'locked' });
    try {
      if (!await authorized()) return await lost();
      if (entry.entryType !== (item.candidate.kind === 'card' ? 'creditCard' : item.candidate.kind)) return await lost();
      if (!(await this.deps.vaults()).some(vault => vault.id === vaultId) || !await authorized()) return await lost();
      if (await this.deps.duplicate(entry, vaultId)) {
        if (!await authorized()) return await lost();
        item.dismissed = true; return { status: 'duplicate' };
      }
      if (!await authorized()) return await lost();
      const result = await this.deps.save(entry, vaultId, authorized, () => this.generation === generation && this.pending.get(id) === item && !item.dismissed && item.expires > this.now());
      if (result.status !== 'saved') return { status: 'error' };
      item.dismissed = true; return result;
    } catch { return await authorized() ? { status: 'error' } : await lost(); }
    finally { item.busy = false; }
  }
}
