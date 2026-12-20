import { createPasskey, fromBase64Url, sha256Digest, signPasskeyAssertion, toBase64Url, type currentVaultPlaintext } from '@palladin/crypto';
import type { InlineAutofillSuggestion } from '@shared/messaging/inline-autofill';
import { passkeyPageResult, type PasskeyBeginResult, type PasskeyChoice, type PasskeyPageRequest, type PasskeyPageResult, type PasskeySignResult } from '@shared/messaging/passkey';
import type { PasskeyCaptureResult, PasskeySaveReview } from '@shared/messaging/passkey-capture';
import type { SessionStatus } from '../session/types';
import { ENTRY_TYPE_CREDENTIAL, ENTRY_TYPE_PASSKEY, type EntryMetadata } from '../vault/entry-metadata';
import { authorizePasskeyScope, type PasskeyScope } from './rp-id';

type MemberSecretV1 = currentVaultPlaintext.MemberSecretV1;
type PasskeySecret = Extract<MemberSecretV1, { entryType: 'passkey' }>;

/** A browser-authored top-frame document; the page supplies none of these fields. */
export interface PasskeySource {
  readonly tabId: number;
  readonly frameId: number;
  readonly browserDocumentId?: string | undefined;
  readonly documentId: string;
  readonly url: string;
}
export interface PasskeyVault { readonly id: string; readonly name: string; readonly isDefault: boolean }

export interface PasskeyRequestDeps {
  now(): number;
  status(): Promise<SessionStatus>;
  metadata(): Promise<EntryMetadata[]>;
  reveal(vaultId: string, entryId: string): Promise<MemberSecretV1>;
  vaults(): Promise<readonly PasskeyVault[]>;
  /** Resolves only after the Entry is durably stored. `assertCurrent` runs immediately before the write and throws when stale. */
  save(secret: MemberSecretV1, vaultId: string, assertCurrent: () => Promise<void>, icon?: string): Promise<{ vaultId: string; entryId: string } | null>;
  /** The site's public catalog icon reference, shown in the review and stored with the Entry. */
  icon?(rpId: string): Promise<string | undefined>;
  /** The source document is still the live top document of its tab. */
  current(source: PasskeySource): Promise<boolean>;
  /** Delivers an outcome settled outside the page's own request to that document. */
  settle(source: PasskeySource, requestId: string, result: PasskeyPageResult): Promise<void>;
  loadIcon?(icon: string): Promise<string | undefined>;
}

interface Candidate { readonly choice: PasskeyChoice; readonly updatedAt: string }
interface Pending {
  readonly requestId: string;
  readonly source: PasskeySource;
  readonly request: PasskeyPageRequest;
  readonly scope: PasskeyScope;
  readonly expires: number;
  readonly candidates?: ReadonlyMap<string, Candidate>;
  duplicate?: PasskeySaveReview['duplicate'] | null;
  icon?: string | undefined;
  saving?: Promise<PasskeyCaptureResult> | undefined;
  result?: PasskeyPageResult;
  ended?: boolean;
}

/** What the page asked of an armed Agent: the browser-authored origin and the client data built here. */
export type AgentPasskeyRequest =
  | { readonly outcome: 'request'; readonly requestId: string; readonly origin: string; readonly rpId: string;
    readonly clientDataJSON: string; readonly allowCredentials: readonly string[] }
  | { readonly outcome: 'timeout' | 'navigated' };
export interface AgentPasskeyAssertion {
  readonly credentialId: string; readonly authenticatorData: string; readonly signature: string; readonly userHandle: string | null;
}
interface AgentArm { readonly documentId: string; readonly rpId: string; done: boolean; resolve(result: AgentPasskeyRequest): void }
interface AgentRequest { readonly requestId: string; readonly source: PasskeySource; readonly clientDataJSON: string; ended?: boolean }
/** An Agent waits this long for the page's passkey request after it was armed. */
export const AGENT_ARM_MS = 120_000;

// Not shorter than the longest page-side deadline of an explicit request (`webauthn.ts`).
const LIFETIME_MS = 10 * 60_000;
const FALLBACK: PasskeyPageResult = { status: 'fallback' };
const key = (vaultId: string, entryId: string) => `${vaultId}\n${entryId}`;
// The vector policy of the crypto contract: a passkey is used by the runtime, never read by an agent.
const AGENT_FIELD_ACCESS = {
  memberLabel: 'never', agentLabel: 'discovery', description: 'never', icon: 'never', color: 'never', entryType: 'discovery',
  'passkey.credentialId': 'onGrantRuntime', 'passkey.rpId': 'discovery', 'passkey.rpName': 'onGrantRuntime',
  'passkey.userHandle': 'onGrantRuntime', 'passkey.username': 'discovery', 'passkey.userDisplayName': 'onGrantRuntime',
  'passkey.algorithm': 'onGrantRuntime', 'passkey.privateKey': 'onGrantRuntime', 'passkey.createdAt': 'onGrantRuntime', notes: 'never',
} as const;

/**
 * Worker-side state of intercepted WebAuthn requests: one per tab, bound to the browser-authored
 * top document that made it. Origin and rpId come from the browser URL, never from the page.
 */
export class PasskeyRequests {
  private readonly pending = new Map<number, Pending>();
  // An Agent signs with its own Grant, so these outlive a lock of the member's Vault.
  private readonly agentArms = new Map<number, AgentArm>();
  private readonly agentRequests = new Map<number, AgentRequest>();
  /** The latest request each tab started; an older initialization must not install itself after it. */
  private readonly latest = new Map<number, { readonly requestId: string }>();
  /** Memory only: the Vault the last passkey was saved to in this unlocked session. */
  private lastVaultId: string | null = null;

  constructor(private readonly deps: PasskeyRequestDeps) {}

  async begin(source: PasskeySource, requestId: string, request: PasskeyPageRequest): Promise<PasskeyBeginResult> {
    const scope = source.frameId === 0 ? authorizePasskeyScope(source.url, request.kind === 'create' ? request.rp.id : request.rpId) : null;
    if (scope === null) return { status: 'fallback' };
    const previous = this.pending.get(source.tabId);
    if (previous && !previous.saving) this.pending.delete(source.tabId);
    const reservation = { requestId };
    this.latest.set(source.tabId, reservation);
    const superseded = () => this.latest.get(source.tabId) !== reservation;
    const arm = this.agentArms.get(source.tabId);
    if (arm && request.kind === 'get' && !request.conditional) {
      this.agentArms.delete(source.tabId);
      // Only the armed document and the Grant's site reach the Agent; anything else ends the arm.
      // `documentId` is the content document the Agent prepared; the browser confirms it is still
      // the tab's current top document.
      const bound = arm.documentId === source.documentId && arm.rpId === scope.rpId && await this.deps.current(source);
      // An operation closed during the probe leaves the request to the member, like an unarmed one.
      if (!arm.done && (!bound || superseded())) arm.resolve({ outcome: 'navigated' });
      else if (!arm.done) {
        const clientDataJSON = toBase64Url(clientDataJson('webauthn.get', request.challenge, scope.origin));
        this.agentRequests.set(source.tabId, { requestId, source, clientDataJSON });
        arm.resolve({ outcome: 'request', requestId, origin: scope.origin, rpId: scope.rpId, clientDataJSON,
          allowCredentials: request.allowCredentials });
        return { status: 'agent' };
      }
    }
    const status = await this.deps.status();
    if (superseded()) return { status: 'fallback' };
    if (status === 'locked') return { status: 'locked' };
    if (status !== 'unlocked' || this.pending.get(source.tabId)?.saving) return { status: 'fallback' };
    // A conditional request waits as long as the page's own call does; the document binding bounds it.
    const conditional = request.kind === 'get' && request.conditional;
    const base = { requestId, source, request, scope, expires: conditional ? Number.POSITIVE_INFINITY : this.deps.now() + LIFETIME_MS };
    if (request.kind === 'create') {
      if (superseded()) return { status: 'fallback' };
      this.pending.set(source.tabId, base);
      return { status: 'review' };
    }
    const candidates = await this.candidates(scope.rpId, request.allowCredentials);
    if (candidates.size === 0 || !await this.deps.current(source) || superseded()) return { status: 'fallback' };
    this.pending.set(source.tabId, { ...base, candidates });
    return { status: 'choices', rpId: scope.rpId, choices: [...candidates.values()].map(item => item.choice) };
  }

  /** One click on an unlocked Vault is the user verification. */
  async sign(source: PasskeySource, requestId: string, vaultId: string, entryId: string): Promise<PasskeySignResult> {
    const pending = this.live(source, requestId);
    if (!pending || pending.request.kind !== 'get' || pending.result || !pending.candidates?.has(key(vaultId, entryId))) return { status: 'failed' };
    const request = pending.request;
    try {
      if (await this.deps.status() !== 'unlocked' || !await this.deps.current(source)) return { status: 'failed' };
      const secret = await this.deps.reveal(vaultId, entryId);
      if (!isPasskey(secret) || secret.content.rpId !== pending.scope.rpId
        || request.allowCredentials.length > 0 && !request.allowCredentials.includes(secret.content.credentialId)) return { status: 'failed' };
      const clientData = clientDataJson('webauthn.get', request.challenge, pending.scope.origin);
      const assertion = signPasskeyAssertion(secret, pending.scope.rpId, sha256Digest(clientData));
      // Identity is checked after the last await: a newer request may have replaced this one meanwhile.
      if (!await this.deps.current(source) || this.live(source, requestId) !== pending || pending.result) return { status: 'failed' };
      const credential = { kind: 'get' as const, id: toBase64Url(assertion.credentialId), clientDataJSON: toBase64Url(clientData),
        authenticatorData: toBase64Url(assertion.authenticatorData), signature: toBase64Url(assertion.signature),
        userHandle: assertion.userHandle ? toBase64Url(assertion.userHandle) : null };
      pending.result = { status: 'credential', credential };
      this.pending.delete(source.tabId);
      return { status: 'credential', credential };
    } catch {
      return { status: 'failed' };
    }
  }

  /** A passkey chosen in the field suggestions of the document with a pending conditional request. */
  async signSuggestion(source: PasskeySource, vaultId: string, entryId: string): Promise<boolean> {
    const pending = this.pending.get(source.tabId);
    if (!pending || pending.request.kind !== 'get' || !pending.request.conditional) return false;
    const result = await this.sign(source, pending.requestId, vaultId, entryId);
    if (result.status !== 'credential') return false;
    await this.deps.settle(source, pending.requestId, { status: 'credential', credential: result.credential }).catch(() => undefined);
    return true;
  }

  /** Passkeys offered in the field suggestions while the page waits on a conditional request. */
  suggestions(source: PasskeySource): InlineAutofillSuggestion[] {
    const pending = this.pending.get(source.tabId);
    if (!pending || pending.request.kind !== 'get' || !pending.request.conditional || !this.matches(pending, source)) return [];
    return [...pending.candidates?.values() ?? []].map(({ choice, updatedAt }) => ({
      kind: 'passkey' as const, vaultId: choice.vaultId, entryId: choice.entryId, name: choice.name, username: choice.account,
      vaultName: choice.vaultName, urlDomain: pending.scope.rpId, updatedAt, match: 'exact' as const,
      ...(choice.iconDataUrl ? { iconDataUrl: choice.iconDataUrl } : {}),
    }));
  }

  /** The isolated world stops waiting: returns an outcome already produced, else hands the request back. */
  async end(source: PasskeySource, requestId: string): Promise<PasskeyPageResult> {
    const agent = this.agentRequests.get(source.tabId);
    if (agent?.requestId === requestId) agent.ended = true;
    if (this.latest.get(source.tabId)?.requestId === requestId) this.latest.delete(source.tabId);
    const pending = this.pending.get(source.tabId);
    if (!pending || pending.requestId !== requestId || !this.matches(pending, source)) return FALLBACK;
    pending.ended = true;
    if (pending.saving) await pending.saving.catch(() => undefined);
    if (this.pending.get(source.tabId) === pending) this.pending.delete(source.tabId);
    return pending.result ?? FALLBACK;
  }

  /** The save frame may open only for a pending registration of its own document. */
  matchesCreate(requestId: string, source: PasskeySource): boolean {
    const pending = this.live(source, requestId);
    return !!pending && pending.request.kind === 'create' && !pending.result && !pending.ended;
  }

  async review(source: PasskeySource, requestId: string): Promise<PasskeyCaptureResult> {
    const pending = this.live(source, requestId);
    if (!pending || pending.request.kind !== 'create' || pending.result || await this.deps.status() !== 'unlocked') return { status: 'stale' };
    const request = pending.request;
    const [metadata, vaults] = await Promise.all([this.deps.metadata(), this.deps.vaults()]);
    if (vaults.length === 0) return { status: 'stale' };
    pending.duplicate = await this.duplicate(pending, metadata);
    pending.icon ??= await this.deps.icon?.(pending.scope.rpId).catch(() => undefined);
    const account = request.user.name.trim().toLowerCase();
    const login = metadata.filter(entry => entry.type === ENTRY_TYPE_CREDENTIAL && account.length > 0
      && entry.username?.trim().toLowerCase() === account && withinRpId(entry.urlDomain, pending.scope.rpId)
      && vaults.some(vault => vault.id === entry.vaultId)).sort((left, right) => left.name.localeCompare(right.name))[0];
    const defaultVaultId = login?.vaultId ?? vaults.find(vault => vault.id === this.lastVaultId)?.id
      ?? vaults.find(vault => vault.isDefault)?.id ?? vaults[0]!.id;
    return { status: 'passkey', review: {
      rpId: pending.scope.rpId, name: entryName(request, pending.scope), account: request.user.name,
      vaults: vaults.map(({ id, name }) => ({ id, name })), defaultVaultId,
      ...(pending.icon ? { icon: pending.icon } : {}),
      ...(pending.duplicate ? { duplicate: pending.duplicate } : {}),
      ...(login ? { login: { vaultName: login.vaultName } } : {}),
    } };
  }

  /** The site gets the credential only after the Entry is stored; a failed save leaves the request open. */
  async save(source: PasskeySource, requestId: string, vaultId: string, authorized: () => Promise<boolean>): Promise<PasskeyCaptureResult> {
    const pending = this.live(source, requestId);
    if (!pending || pending.request.kind !== 'create' || pending.result || pending.saving || pending.ended) return { status: 'stale' };
    const operation = this.store(pending, vaultId, authorized);
    pending.saving = operation;
    try { return await operation; }
    finally { pending.saving = undefined; }
  }

  async anotherDevice(source: PasskeySource, requestId: string): Promise<PasskeyCaptureResult> {
    const pending = this.live(source, requestId);
    if (!pending || pending.saving || pending.result) return { status: 'stale' };
    this.pending.delete(source.tabId);
    await this.deps.settle(source, requestId, FALLBACK).catch(() => undefined);
    return { status: 'dismissed' };
  }

  clear(): void { this.pending.clear(); this.latest.clear(); this.lastVaultId = null; }
  clearTab(tabId: number): void {
    this.pending.delete(tabId); this.latest.delete(tabId); this.agentRequests.delete(tabId);
    this.navigated(tabId);
  }

  /** Any navigation in the armed tab ends the Agent's arm. */
  navigated(tabId: number): void {
    const arm = this.agentArms.get(tabId);
    this.agentArms.delete(tabId);
    arm?.resolve({ outcome: 'navigated' });
  }

  /**
   * Arms one Agent sign-in: the first explicit passkey request of this exact document for the
   * Grant's rpId goes to the Agent, never to the member's surfaces. Later requests are ordinary.
   */
  armAgent(tabId: number, documentId: string, rpId: string): { readonly request: Promise<AgentPasskeyRequest>; disarm(): void } {
    this.navigated(tabId);
    let resolve!: (result: AgentPasskeyRequest) => void;
    const request = new Promise<AgentPasskeyRequest>(done => { resolve = done; });
    const timer = setTimeout(() => finish({ outcome: 'timeout' }), AGENT_ARM_MS);
    const arm: AgentArm = { documentId, rpId, done: false, resolve: result => finish(result) };
    const finish = (result: AgentPasskeyRequest) => {
      arm.done = true;
      clearTimeout(timer);
      if (this.agentArms.get(tabId) === arm) this.agentArms.delete(tabId);
      resolve(result);
    };
    this.agentArms.set(tabId, arm);
    return { request, disarm: () => finish({ outcome: 'timeout' }) };
  }

  /** The Agent's answer: an assertion signed by its runtime, or `null` to refuse the page. */
  async answerAgent(tabId: number, requestId: string, assertion: AgentPasskeyAssertion | null): Promise<boolean> {
    const pending = this.agentRequests.get(tabId);
    if (!pending || pending.requestId !== requestId) return false;
    this.agentRequests.delete(tabId);
    if (pending.ended) return false;
    const parsed = assertion === null ? null : passkeyPageResult.safeParse({ status: 'credential', credential: { kind: 'get',
      id: assertion.credentialId, clientDataJSON: pending.clientDataJSON, authenticatorData: assertion.authenticatorData,
      signature: assertion.signature, userHandle: assertion.userHandle } });
    // A refused or malformed answer ends the page's call without a credential and without the browser's prompt.
    const result: PasskeyPageResult = parsed?.success ? parsed.data : { status: 'aborted' };
    try { await this.deps.settle(pending.source, requestId, result); } catch { return false; }
    return result.status === 'credential';
  }

  private async store(pending: Pending, vaultId: string, authorized: () => Promise<boolean>): Promise<PasskeyCaptureResult> {
    if (pending.request.kind !== 'create') return { status: 'stale' };
    const request = pending.request;
    const metadata = await this.deps.metadata();
    pending.duplicate ??= await this.duplicate(pending, metadata);
    if (pending.duplicate || !(await this.deps.vaults()).some(vault => vault.id === vaultId)) return { status: 'failed' };
    if (!await authorized() || !await this.deps.current(pending.source)) return { status: 'stale' };
    let created: ReturnType<typeof createPasskey>;
    try {
      created = createPasskey({ rpId: pending.scope.rpId, rpName: request.rp.name || null, userHandle: request.user.id,
        username: request.user.name, userDisplayName: request.user.displayName || null, algorithms: request.algorithms,
        createdAt: new Date(this.deps.now()).toISOString() });
    } catch { return { status: 'failed' }; }
    const label = entryName(request, pending.scope);
    const secret: PasskeySecret = { schema: 'palladin.member-secret.v1', memberLabel: label, agentLabel: label, discoverable: true,
      description: null, icon: null, color: null, agentFieldAccess: { ...AGENT_FIELD_ACCESS }, entryType: 'passkey', content: created.content };
    const clientData = clientDataJson('webauthn.create', request.challenge, pending.scope.origin);
    const credential = { kind: 'create' as const, id: created.content.credentialId, clientDataJSON: toBase64Url(clientData),
      attestationObject: toBase64Url(created.attestationObject), authenticatorData: toBase64Url(created.authenticatorData),
      publicKey: toBase64Url(created.publicKey), publicKeyAlgorithm: created.publicKeyAlgorithm };
    let saved: { vaultId: string; entryId: string } | null;
    try {
      saved = await this.deps.save(secret, vaultId, async () => {
        if (this.pending.get(pending.source.tabId) !== pending || pending.ended || !await authorized()) throw new Error('Passkey request is no longer authorized');
      }, pending.icon);
    } catch { return { status: 'failed' }; }
    if (!saved) return { status: 'failed' };
    this.lastVaultId = saved.vaultId;
    pending.result = { status: 'credential', credential };
    if (this.pending.get(pending.source.tabId) === pending) this.pending.delete(pending.source.tabId);
    await this.deps.settle(pending.source, pending.requestId, pending.result).catch(() => undefined);
    return { status: 'saved', vaultId: saved.vaultId, entryId: saved.entryId };
  }

  private async candidates(rpId: string, allow: readonly string[]): Promise<Map<string, Candidate>> {
    const entries = (await this.deps.metadata()).filter(entry => entry.type === ENTRY_TYPE_PASSKEY && entry.urlDomain?.toLowerCase() === rpId)
      .sort((left, right) => left.name.localeCompare(right.name));
    const icons = new Map<string, Promise<string | undefined>>();
    const result = new Map<string, Candidate>();
    for (const entry of entries) {
      if (allow.length > 0) {
        const secret = await this.deps.reveal(entry.vaultId, entry.id).catch(() => null);
        if (!secret || !isPasskey(secret) || !allow.includes(secret.content.credentialId)) continue;
      }
      if (entry.icon && this.deps.loadIcon && !icons.has(entry.icon)) icons.set(entry.icon, this.deps.loadIcon(entry.icon).catch(() => undefined));
      const iconDataUrl = entry.icon ? await icons.get(entry.icon) : undefined;
      result.set(key(entry.vaultId, entry.id), { updatedAt: entry.updatedAt, choice: { vaultId: entry.vaultId, entryId: entry.id,
        name: entry.name, account: entry.username ?? '', vaultName: entry.vaultName, ...(iconDataUrl ? { iconDataUrl } : {}) } });
    }
    return result;
  }

  /** The same rpId and user handle, or a credential the site excluded, is never registered twice. */
  private async duplicate(pending: Pending, metadata: readonly EntryMetadata[]): Promise<PasskeySaveReview['duplicate'] | null> {
    if (pending.request.kind !== 'create') return null;
    const { user, excludeCredentials } = pending.request;
    for (const entry of metadata) {
      if (entry.type !== ENTRY_TYPE_PASSKEY || entry.urlDomain?.toLowerCase() !== pending.scope.rpId) continue;
      const secret = await this.deps.reveal(entry.vaultId, entry.id);
      if (isPasskey(secret) && (secret.content.userHandle === user.id || excludeCredentials.includes(secret.content.credentialId)))
        return { name: entry.name, vaultName: entry.vaultName };
    }
    return null;
  }

  private live(source: PasskeySource, requestId: string): Pending | null {
    const pending = this.pending.get(source.tabId);
    if (!pending || pending.requestId !== requestId || !this.matches(pending, source)) return null;
    if (pending.expires <= this.deps.now() && !pending.saving) { this.pending.delete(source.tabId); return null; }
    return pending;
  }

  private matches(pending: Pending, source: PasskeySource): boolean {
    // Same-document history changes keep the document and its origin; the URL itself may change.
    return pending.source.tabId === source.tabId && pending.source.frameId === source.frameId && originOf(source.url) === pending.scope.origin
      && pending.source.browserDocumentId === source.browserDocumentId && pending.source.documentId === source.documentId;
  }
}

function originOf(url: string): string | null {
  try { return new URL(url).origin; } catch { return null; }
}

function isPasskey(secret: MemberSecretV1): secret is PasskeySecret { return secret.entryType === 'passkey'; }

function withinRpId(domain: string | undefined, rpId: string): boolean {
  let host: string;
  try { host = new URL(domain?.includes('://') ? domain : `https://${domain ?? ''}`).hostname.toLowerCase(); } catch { return false; }
  return host === rpId || host.endsWith(`.${rpId}`);
}

function entryName(request: Extract<PasskeyPageRequest, { kind: 'create' }>, scope: PasskeyScope): string {
  return request.rp.name.trim() || scope.rpId;
}

/** WebAuthn CollectedClientData in its specified member order, built from the browser-authored origin. */
function clientDataJson(type: 'webauthn.create' | 'webauthn.get', challenge: string, origin: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ type, challenge: toBase64Url(fromBase64Url(challenge, 1024)), origin, crossOrigin: false }));
}
