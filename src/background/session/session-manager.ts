/**
 * The service worker's session brain: login, unlock, lock, logout, and the
 * auto-lock lifecycle — a session SEPARATE from the web panel's (plan §12.4).
 *
 * Key material lives only as `Uint8Array` buffers in this worker instance.
 * A service-worker restart loses the keys and returns the session to locked.
 * `lock` wipes the buffers; `logout` additionally clears tokens. The JWT can outlive the keys (auto-lock),
 * so `unlock` re-derives keys OFFLINE from the cached, non-secret account
 * material — no re-login, no network.
 *
 * Everything is dependency-injected (store, auth client, alarms, hooks, clock)
 * so the whole lifecycle is unit-testable against fakes.
 */

import { assertSameSharedUnlockKeys } from "../../shared/crypto/shared-unlock-receiver";
import { releaseKey } from "../../shared/crypto/core";
import type { SharedUnlockSourceSession } from "./shared-unlock-source";
import type { SharedUnlockSettingsSession } from './shared-unlock-settings';
import {
  type BrowserSessionEnvelope,
  type BrowserSessionEnvelopeContext,
  type SecretKeyHandle,
  deriveIdentityV2Keys,
  openAccountPrivateKeyHandle,
  fromBase64Url,
  openBrowserSessionEnvelope,
  sealBrowserSessionEnvelope,
  toBase64Url,
  verifyExtensionConnectRedeem,
  wipe,
  type ExtensionConnectOpened,
  type SharedUnlockKeyContext,
} from "@palladin/crypto";

import {
  AuthClient,
  isTotpRequired,
  type AccountResponse,
  type AuthResponse,
  type LoginKdfBootstrap,
} from "./auth-client";
import {
  AutoLock,
  DEFAULT_AUTO_LOCK_POLICY,
  policyIdleMs,
  type AutoLockPolicy,
} from "./auto-lock";
import {
  NoopPushRegistration,
  NoopSyncTrigger,
  SessionHooks,
  type PushRegistration,
  type SyncTrigger,
} from "./hooks";
import { SessionStore } from "./session-store";
import type { PrepareManualUnlock, PreparedManualUnlock } from "./manual-unlock";
import { unlockDeadline, type SessionUnlockLimits, type SharedUnlockInstaller } from "./shared-unlock-install";
import { MasterPasswordUnlock, type UnlockSource } from "./unlock-source";
import {
  assertSecretKeyProfile,
  bindAccountSecretToOrigin,
  browserAccountSecretDevice,
  isSecretKeyProfile,
  loadAccountSecretWithFallback,
  loadDeviceAccountSecret,
  MAXIMUM_SECURITY_VERSION,
  type AccountSecretDevice,
} from "./identity-profile";
import { SecretKeyEnrollment, type SecretKeyScope } from "./secret-key-enrollment";
import {
  SessionError,
  type AccountMaterial,
  type DerivedSessionKeys,
  type LoginResult,
  type SessionKeys,
  type SessionStatus,
  type SessionTokens,
} from "./types";

export interface SessionManagerDeps {
  store: SessionStore;
  authClient: AuthClient;
  autoLock: AutoLock;
  hooks?: SessionHooks;
  sync?: SyncTrigger;
  push?: PushRegistration;
  now?: () => number;
  createPasswordUnlock?: (password: string) => UnlockSource;
  pendingTotpTimers?: {
    schedule(callback: () => void, delayMs: number): unknown;
    cancel(handle: unknown): void;
  };
  /** Browser-owned stable extension ID. Updates keep it; a different client fails closed. */
  clientId?: string;
  /** Absolute durable-session lifetime. Mirrors the backend refresh-session lifetime. */
  durableSessionTtlMs?: number;
  /** Optional sharing preparation never prevents the client's own manual unlock. */
  prepareManualUnlock?: PrepareManualUnlock;
  /** Only after successfully admitted own input updates the live local limits. */
  onOwnActivity?: () => void;
  /** Persist a shorter live local limit; never an activity/renewal event. */
  onOwnPolicyChanged?: () => Promise<void>;
  /** Explicit popup action only; expiry/security cleanup never invokes this. */
  recordManualClosing?: (accountId: string, action: "lock" | "logout") => Promise<void>;
  retireSharedUnlock?: (scope: Pick<SessionTokens, "userId" | "apiUrl">) => void;
  deliverManualClosing?: (session: SessionTokens, assertCurrent: () => void) => Promise<void>;
  accountSecrets?: AccountSecretDevice;
  /** The only server a Secret Key record without an origin can belong to; null when uncertain. */
  unboundSecretOrigin?: () => string | null;
}

function isMemberKeyVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

/** Transport decoding only; the crypto core binds the session's account to the grant. */
function redeemedTokens(response: unknown, apiUrl: string): SessionTokens {
  const session = (response as { session?: Record<string, unknown> } | null)?.session;
  const accessToken = session?.["accessToken"], refreshToken = session?.["refreshToken"], userId = session?.["userId"];
  if (typeof accessToken !== "string" || typeof refreshToken !== "string" || typeof userId !== "string"
    || !accessToken || !refreshToken || accessToken.length > MAX_ACCESS_TOKEN_CHARS || refreshToken.length > MAX_REFRESH_TOKEN_CHARS) {
    throw new SessionError("network", "Extension connect response failed validation");
  }
  return { accessToken, refreshToken, userId, apiUrl };
}

/** Worker-only transaction for one extension connect `offer`. */
export interface ExtensionConnectInstaller {
  readonly signal: AbortSignal;
  assertCurrent(): void;
  cancel(): void;
  /** Redeems, verifies and installs; takes ownership of the opened MasterKey and Secret Key. */
  complete(opened: ExtensionConnectOpened): Promise<{ readonly accountId: string; readonly email: string }>;
}

export const PENDING_TOTP_TTL_MS = 5 * 60 * 1_000;
export const DURABLE_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1_000;

interface ActiveDurableSessionPayload extends SessionTokens {
  readonly state: "active";
  /** From the authenticated account state at sign-in; never from a Vault envelope. */
  readonly memberKeyVersion: number;
}

interface RefreshPendingDurableSessionPayload {
  readonly state: "refresh-pending";
}

type DurableSessionPayload =
  | ActiveDurableSessionPayload
  | RefreshPendingDurableSessionPayload;

const MAX_ACCESS_TOKEN_CHARS = 32_768;
const MAX_REFRESH_TOKEN_CHARS = 8_192;

class SessionLifecycleChangedError extends Error {
  constructor() {
    super("Session lifecycle changed while unlocking");
    this.name = "SessionLifecycleChangedError";
  }
}

interface PendingTotpContext {
  readonly challengeToken: string;
  readonly apiUrl: string;
  readonly lifecycleGeneration: number;
  readonly bootstrap: LoginKdfBootstrap & { readonly accountId: string };
  readonly masterKey: SecretKeyHandle;
  readonly authCredential: Uint8Array;
  /** Proven by the private-key unwrap before it is stored on this device. */
  readonly accountSecret: Uint8Array;
}

export class SessionManager {
  private readonly store: SessionStore;
  private readonly authClient: AuthClient;
  private readonly autoLock: AutoLock;
  private readonly now: () => number;
  private readonly createPasswordUnlock: (password: string) => UnlockSource;
  private readonly pendingTotpTimers: NonNullable<SessionManagerDeps["pendingTotpTimers"]>;
  private readonly clientId: string;
  private readonly durableSessionTtlMs: number;
  private readonly prepareManualUnlock: PrepareManualUnlock | undefined;
  private readonly onOwnActivity: SessionManagerDeps["onOwnActivity"];
  private readonly onOwnPolicyChanged: SessionManagerDeps["onOwnPolicyChanged"];
  private policyRevision = 0;
  private autoLockTail: Promise<void> = Promise.resolve();
  private readonly recordManualClosing: SessionManagerDeps["recordManualClosing"];
  private readonly retireSharedUnlock: SessionManagerDeps["retireSharedUnlock"];
  private readonly deliverManualClosing: SessionManagerDeps["deliverManualClosing"];
  private readonly accountSecrets: AccountSecretDevice;
  private readonly unboundSecretOrigin: () => string | null;

  readonly hooks: SessionHooks;
  readonly secretKey: SecretKeyEnrollment;
  private readonly sync: SyncTrigger;
  private readonly push: PushRegistration;

  /** In-memory keys — the authoritative live copy while unlocked. */
  private keys: SessionKeys | null = null;
  private keyInstalledAt = Infinity;
  private lastActivityAt = -Infinity;
  private keyScope: Pick<SessionTokens, "userId" | "apiUrl"> | null = null;
  private tokens: SessionTokens | null = null;
  /** Member key version bound to {@link tokens}; survives lock like the tokens do. */
  private boundMemberKeyVersion: number | null = null;
  private pendingTotp: PendingTotpContext | null = null;
  private pendingTotpTimer: unknown | null = null;
  private lifecycleGeneration = 0;
  private lifecycleTerminations = 0;
  private readonly inFlightKeyMaterial = new Set<Uint8Array | SecretKeyHandle>();
  private durableMutationTail: Promise<void> = Promise.resolve();
  private refreshInFlight: Promise<string | null> | null = null;
  private loginInFlight = false;
  private unlocksInFlight = 0;
  private sharedUnlockAttempt = 0;
  private extensionConnectAbort: AbortController | null = null;
  private sharedUnlockReceiverAbort: AbortController | null = null;
  private readonly sharedUnlockSourceAborts = new Set<AbortController>();
  private readonly sharedUnlockSettingsAborts = new Set<AbortController>();
  private sharedUnlockLimits: SessionUnlockLimits | null = null;
  private sharedUnlockLocalDeadline = Infinity;
  private sessionClearGeneration = 0;
  private accountRemovalGeneration = 0;

  constructor(deps: SessionManagerDeps) {
    this.store = deps.store;
    this.authClient = deps.authClient;
    this.autoLock = deps.autoLock;
    this.hooks = deps.hooks ?? new SessionHooks();
    this.sync = deps.sync ?? new NoopSyncTrigger();
    this.push = deps.push ?? new NoopPushRegistration();
    this.now = deps.now ?? (() => Date.now());
    this.accountSecrets = deps.accountSecrets ?? browserAccountSecretDevice;
    this.unboundSecretOrigin = deps.unboundSecretOrigin ?? (() => null);
    this.secretKey = new SecretKeyEnrollment(this.authClient, this.now);
    this.createPasswordUnlock = deps.createPasswordUnlock
      ?? ((password) => new MasterPasswordUnlock(password, this.accountSecrets));
    this.clientId = deps.clientId ?? "palladin-browser-extension-test-client";
    this.durableSessionTtlMs = deps.durableSessionTtlMs ?? DURABLE_SESSION_TTL_MS;
    this.prepareManualUnlock = deps.prepareManualUnlock;
    this.onOwnActivity = deps.onOwnActivity;
    this.onOwnPolicyChanged = deps.onOwnPolicyChanged;
    this.recordManualClosing = deps.recordManualClosing;
    this.retireSharedUnlock = deps.retireSharedUnlock;
    this.deliverManualClosing = deps.deliverManualClosing;
    if (
      !Number.isSafeInteger(this.durableSessionTtlMs)
      || this.durableSessionTtlMs <= 0
    ) {
      throw new TypeError("Durable session TTL must be a positive safe integer");
    }
    this.pendingTotpTimers = deps.pendingTotpTimers ?? {
      schedule: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
      cancel: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }

  /**
   * Initialize after a service-worker restart. Keys are intentionally not
   * recoverable from storage, so a token-bearing session comes back locked.
   */
  async initialize(): Promise<SessionStatus> {
    // Chrome alarms outlive an MV3 worker instance. Since the corresponding
    // in-memory keys do not, discard the previous worker's stale deadline.
    this.autoLock.disarm();
    await this.store.clearLegacyPlaintext();
    return this.getStatus();
  }

  async getStatus(): Promise<SessionStatus> {
    if (this.getKeys()) return "unlocked";
    if (await this.getBoundMemoryTokens()) return "locked";
    return await this.getBoundEnvelope() ? "locked" : "signed-out";
  }

  /** Live keys for in-worker consumers (fill engine, later). Null when locked. */
  getKeys(): SessionKeys | null {
    // Browser alarms can be delayed by suspension. Enforce the inherited
    // deadline synchronously at the key-use boundary as well.
    if (this.sharedUnlockLimits && this.now() >= Math.min(unlockDeadline(this.sharedUnlockLimits), this.sharedUnlockLocalDeadline)) {
      void this.lock("idle");
    }
    return this.keys;
  }

  /** Snapshot for an in-worker coordinator; contains no key or token. */
  getSharedUnlockLimits(): SessionUnlockLimits | null {
    return this.getKeys() && this.sharedUnlockLimits ? {
      ...this.sharedUnlockLimits,
      idleDeadlineMs: Math.min(this.sharedUnlockLimits.idleDeadlineMs, this.sharedUnlockLocalDeadline),
    } : null;
  }

  /** Capture own authority before producing a source offer. No storage read,
   * activity update, token refresh or peer-selected session is allowed here. */
  captureSharedUnlockSource(): SharedUnlockSourceSession {
    const generation = this.captureLifecycleGeneration();
    const attempt = this.sharedUnlockAttempt;
    const controller = new AbortController();
    let keys = this.getKeys();
    let tokens = this.tokens;
    const read = () => {
      this.assertLifecycleGeneration(generation);
      const limits = this.getSharedUnlockLimits();
      if (controller.signal.aborted || !keys || !tokens || !limits
        || this.keys !== keys || this.tokens !== tokens || this.refreshInFlight
        || this.loginInFlight || this.unlocksInFlight > 0 || this.pendingTotp
        || attempt !== this.sharedUnlockAttempt) throw new SessionLifecycleChangedError();
      this.assertApiUrl(tokens.apiUrl);
      return { keys, tokens, limits };
    };
    const dispose = () => {
      keys = null;
      tokens = null;
      this.sharedUnlockSourceAborts.delete(controller);
      controller.abort();
    };
    read();
    this.sharedUnlockSourceAborts.add(controller);
    controller.signal.addEventListener("abort", dispose, { once: true });
    return { signal: controller.signal, read, dispose };
  }

  captureSharedUnlockSettingsSession(): SharedUnlockSettingsSession {
    const generation = this.captureLifecycleGeneration(), controller = new AbortController();
    let tokens = this.tokens;
    const read = () => {
      this.assertLifecycleGeneration(generation);
      if (controller.signal.aborted || !tokens || this.tokens !== tokens || this.refreshInFlight
        || this.loginInFlight || this.unlocksInFlight > 0 || this.pendingTotp) throw new SessionLifecycleChangedError();
      this.assertApiUrl(tokens.apiUrl);
      return tokens;
    };
    const dispose = () => {
      tokens = null;
      this.sharedUnlockSettingsAborts.delete(controller);
      controller.abort();
    };
    read();
    this.sharedUnlockSettingsAborts.add(controller);
    controller.signal.addEventListener('abort', dispose, { once: true });
    return { signal: controller.signal, read, dispose };
  }

  /** Keep the exact own token lineage across the intentional key wipe. A
   * later unlock/login must not become the authority of an old Settings action. */
  async lockSharedUnlockSettingsSession(source: SharedUnlockSettingsSession): Promise<SharedUnlockSettingsSession> {
    const tokens = source.read(), expectedGeneration = this.lifecycleGeneration + 1;
    await this.lock();
    this.assertLifecycleGeneration(expectedGeneration);
    if (this.tokens !== tokens) throw new SessionLifecycleChangedError();
    this.assertApiUrl(tokens.apiUrl);
    return this.captureSharedUnlockSettingsSession();
  }

  private invalidateSharedUnlockSettings(): void {
    const pending = [...this.sharedUnlockSettingsAborts];
    this.sharedUnlockSettingsAborts.clear();
    for (const controller of pending) controller.abort();
  }

  private invalidateSharedUnlockSources(): void {
    const pending = [...this.sharedUnlockSourceAborts];
    this.sharedUnlockSourceAborts.clear();
    for (const controller of pending) controller.abort();
  }

  /**
   * Capture before the receiver sends any proof. The route fence must reject
   * navigation, OFF, disconnect and changed account/organization/generations.
   * A successful commit whose installation fails is revoked by the coordinator
   * through ordinary own-session logout, never a linked group logout.
   */
  async beginSharedUnlockInstall(
    accountId: string,
    apiUrl: string,
    assertRouteCurrent: () => void,
    replaceUnlocked = false,
  ): Promise<SharedUnlockInstaller> {
    if (replaceUnlocked) return this.beginSharedUnlockReplacement(accountId, apiUrl, assertRouteCurrent);
    const generation = this.captureLifecycleGeneration();
    const clearGeneration = this.sessionClearGeneration;
    const attempt = ++this.sharedUnlockAttempt;
    this.invalidateSharedUnlockSources();
    this.sharedUnlockReceiverAbort?.abort();
    const receiverAbort = new AbortController();
    this.sharedUnlockReceiverAbort = receiverAbort;
    let cancelled = false;
    let consumed = false;
    let completed = false;
    let pendingKeys: SessionKeys | null = null;
    const checkLocal = () => {
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
      if (cancelled || receiverAbort.signal.aborted || attempt !== this.sharedUnlockAttempt || this.loginInFlight || this.unlocksInFlight > 0 || this.pendingTotp || this.keys) {
        throw new SessionLifecycleChangedError();
      }
    };
    const assertCurrent = () => {
      checkLocal();
      assertRouteCurrent();
      checkLocal();
    };
    try {
      assertCurrent();
      const existingAccountId = await this.getUserId();
      assertCurrent();
      if (existingAccountId && existingAccountId !== accountId) throw new SessionLifecycleChangedError();
      const previousEnvelope = await this.getBoundEnvelope();
      assertCurrent();
      return {
        get completed() { return completed; },
        signal: receiverAbort.signal,
        assertCurrent,
        cancel: () => {
          if (completed) return;
          cancelled = true;
          if (this.sharedUnlockReceiverAbort === receiverAbort) this.sharedUnlockReceiverAbort = null;
          receiverAbort.abort();
          if (pendingKeys) this.wipeSessionKeys(pendingKeys);
        },
        install: async ({ tokens, material, keys, limits, checkpoint }) => {
          // Ownership already moved to the live session. A duplicate cannot wipe
          // its buffers (nor use them to replace or renew that session).
          if (consumed && [this.keys, pendingKeys].some(owned => owned
            && (owned.masterKey === keys.masterKey || owned.privateKey === keys.privateKey))) {
            throw new SessionLifecycleChangedError();
          }
          let envelope: BrowserSessionEnvelope | null = null;
          let published = false;
          // Own the buffers immediately, including a duplicate install call.
          this.trackSessionKeys(keys);
          try {
            if (consumed) throw new SessionLifecycleChangedError();
            consumed = true;
            pendingKeys = keys;
            assertCurrent();
            if (tokens.userId !== accountId || material.accountId !== accountId || tokens.apiUrl !== apiUrl) {
              throw new SessionLifecycleChangedError();
            }
            const inherited = { ...limits };
            const assertInstallCurrent = () => {
              assertCurrent();
              if (this.now() >= unlockDeadline(inherited)) throw new SessionLifecycleChangedError();
            };
            assertInstallCurrent();
            const issuedAt = this.now();
            envelope = await this.sealDurablePayload({ state: "active", ...tokens, memberKeyVersion: keys.memberKeyVersion }, keys.masterKey, {
              apiUrl, accountId, clientId: this.clientId,
              identitySecurityVersion: material.kdf.securityVersion,
              minimumIdentitySecurityVersion: material.kdf.minimumSecurityVersion,
              kdfProfileId: material.kdf.profileId, kdfSalt: material.kdf.kdfSalt,
              encryptedPrivateKey: material.encryptedPrivateKey,
              issuedAt, expiresAt: issuedAt + this.durableSessionTtlMs,
            });
            assertInstallCurrent();
            await this.runDurableMutation(async () => {
              assertInstallCurrent();
              await this.store.setSealedSession(envelope!);
              assertInstallCurrent();
            });
            assertInstallCurrent();
            await this.setUnlocked(keys, accountId, generation, inherited, assertInstallCurrent, tokens, checkpoint);
            assertRouteCurrent();
            if (cancelled || attempt !== this.sharedUnlockAttempt || this.now() >= unlockDeadline(inherited)) {
              throw new SessionLifecycleChangedError();
            }
            published = this.keys === keys && this.isLifecycleCurrent(generation);
            if (!published) throw new SessionLifecycleChangedError();
            completed = true;
            if (this.sharedUnlockReceiverAbort === receiverAbort) this.sharedUnlockReceiverAbort = null;
          } finally {
            if (pendingKeys === keys) pendingKeys = null;
            this.untrackSessionKeys(keys);
            if (!published) {
              if (this.keys === keys) {
                this.wipeKeys();
                this.tokens = null;
                this.autoLock.disarm();
                // Notify surfaces even if an unlocked listener threw. Cleanup
                // must finish regardless of another subscriber's exception.
                try { this.hooks.emitLocked({ userId: accountId }); } catch { /* keys already erased */ }
              }
              this.wipeSessionKeys(keys);
              if (envelope) {
                const written = envelope;
                await this.runDurableMutation(async () => {
                  const current = await this.store.getSealedSession();
                  if (current?.encodedSuitePayload !== written.encodedSuitePayload) return;
                  if (previousEnvelope && clearGeneration === this.sessionClearGeneration
                    && apiUrl === this.authClient.currentApiUrl()) await this.store.setSealedSession(previousEnvelope);
                  else await this.store.clearSealedSession();
                });
              }
            }
          }
        },
      };
    } catch (error) {
      if (this.sharedUnlockReceiverAbort === receiverAbort) this.sharedUnlockReceiverAbort = null;
      receiverAbort.abort();
      throw error;
    }
  }

  private async beginSharedUnlockReplacement(accountId: string, apiUrl: string,
    assertRouteCurrent: () => void): Promise<SharedUnlockInstaller> {
    const generation = this.captureLifecycleGeneration(), attempt = this.sharedUnlockAttempt;
    const clearGeneration = this.sessionClearGeneration, policyRevision = this.policyRevision;
    const ownKeys = this.getKeys(), ownTokens = this.tokens, ownLimits = this.getSharedUnlockLimits();
    const ownDeadline = this.sharedUnlockLocalDeadline, activityAt = this.lastActivityAt;
    this.sharedUnlockReceiverAbort?.abort();
    const abort = new AbortController();
    this.sharedUnlockReceiverAbort = abort;
    let completed = false, consumed = false;
    let pendingKeys: SessionKeys | null = null;
    const erasePending = () => { if (pendingKeys) this.wipeSessionKeys(pendingKeys); };
    abort.signal.addEventListener("abort", erasePending, { once: true });
    const assertCurrent = () => {
      this.assertLifecycleGeneration(generation); this.assertApiUrl(apiUrl);
      if (abort.signal.aborted || this.sharedUnlockReceiverAbort !== abort || attempt !== this.sharedUnlockAttempt
        || !ownKeys || !ownTokens || !ownLimits || this.getKeys() !== ownKeys || this.tokens !== ownTokens
        || ownTokens.userId !== accountId || ownTokens.apiUrl !== apiUrl || this.refreshInFlight
        || this.loginInFlight || this.unlocksInFlight > 0 || this.pendingTotp || policyRevision !== this.policyRevision
        || this.now() >= Math.min(ownDeadline, unlockDeadline(ownLimits))) throw new SessionLifecycleChangedError();
      assertRouteCurrent();
    };
    const cancel = () => {
      if (completed) return;
      abort.abort();
      if (this.sharedUnlockReceiverAbort === abort) this.sharedUnlockReceiverAbort = null;
    };
    try {
      assertCurrent();
      const record = await this.store.getAutoLock(); assertCurrent();
      const policy = record?.policy ?? DEFAULT_AUTO_LOCK_POLICY;
      const idle = policyIdleMs(policy);
      const localDeadline = Math.min(ownDeadline, idle === null ? Infinity : activityAt + idle);
      return { get completed() { return completed; }, signal: abort.signal, assertCurrent, cancel,
        assertInstalled: () => {
          this.assertLifecycleGeneration(generation); this.assertApiUrl(apiUrl);
          if (!completed || this.getKeys() !== ownKeys || this.sharedUnlockAttempt !== attempt + 1
            || !this.getSharedUnlockLimits()) throw new SessionLifecycleChangedError();
        },
        install: async ({ tokens, material, keys, limits, checkpoint }) => {
          try {
            if (consumed || keys === ownKeys || keys.masterKey === ownKeys!.masterKey || keys.privateKey === ownKeys!.privateKey) {
              throw new SessionLifecycleChangedError();
            }
            consumed = true; pendingKeys = keys; this.trackSessionKeys(keys); assertCurrent();
            if (tokens.userId !== accountId || tokens.apiUrl !== apiUrl || material.accountId !== accountId) throw new SessionLifecycleChangedError();
            await assertSameSharedUnlockKeys(keys, ownKeys!); assertCurrent();
            const inherited = { unlockedAtMs: Math.min(ownLimits!.unlockedAtMs, limits.unlockedAtMs),
              idleDeadlineMs: Math.min(ownLimits!.idleDeadlineMs, limits.idleDeadlineMs, localDeadline),
              absoluteDeadlineMs: Math.min(ownLimits!.absoluteDeadlineMs, limits.absoluteDeadlineMs),
              offlineDeadlineMs: Math.min(ownLimits!.offlineDeadlineMs, limits.offlineDeadlineMs) };
            const check = () => { assertCurrent(); if (this.now() >= unlockDeadline(inherited)) throw new SessionLifecycleChangedError(); };
            check();
            if (checkpoint) inherited.idleDeadlineMs = Math.min(inherited.idleDeadlineMs, await checkpoint(unlockDeadline(inherited)));
            check();
            const issuedAt = this.now();
            const envelope = await this.sealDurablePayload({ state: "active", ...tokens, memberKeyVersion: keys.memberKeyVersion }, keys.masterKey, {
              apiUrl, accountId, clientId: this.clientId, identitySecurityVersion: material.kdf.securityVersion,
              minimumIdentitySecurityVersion: material.kdf.minimumSecurityVersion, kdfProfileId: material.kdf.profileId,
              kdfSalt: material.kdf.kdfSalt, encryptedPrivateKey: material.encryptedPrivateKey,
              issuedAt, expiresAt: issuedAt + this.durableSessionTtlMs,
            });
            check();
            // Refresh waits for this entire write/publication/rollback transaction.
            await this.runDurableMutation(async () => {
              check();
              const previous = await this.store.getSealedSession(); check();
              try {
                await this.store.setSealedSession(envelope); check();
                this.autoLock.arm(policy, activityAt, unlockDeadline(inherited));
                this.tokens = tokens;
                this.sharedUnlockLimits = inherited;
                this.sharedUnlockLocalDeadline = Math.min(localDeadline, unlockDeadline(inherited));
                this.sharedUnlockAttempt++;
                completed = true;
                this.sharedUnlockReceiverAbort = null;
                this.invalidateSharedUnlockSources(); this.invalidateSharedUnlockSettings();
              } finally {
                if (!completed) {
                  const current = await this.store.getSealedSession();
                  if (current?.encodedSuitePayload === envelope.encodedSuitePayload) {
                    if (previous && clearGeneration === this.sessionClearGeneration && apiUrl === this.authClient.currentApiUrl()) {
                      await this.store.setSealedSession(previous);
                    } else await this.store.clearSealedSession();
                  }
                }
              }
            });
          } finally {
            if (pendingKeys === keys) {
              pendingKeys = null; this.untrackSessionKeys(keys);
            }
            // Never erase the live buffers, even on a malformed duplicate call.
            if (keys.masterKey !== ownKeys?.masterKey) releaseKey(keys.masterKey);
            if (keys.privateKey !== ownKeys?.privateKey) releaseKey(keys.privateKey);
            if (!completed) cancel();
          }
        },
      };
    } catch (error) { cancel(); throw error; }
  }

  /**
   * Current access token for in-worker REST consumers (the vault data layer), or
   * null when signed out. Read straight from the store so it always reflects the
   * latest rotation.
   */
  async getAccessToken(): Promise<string | null> {
    const tokens = await this.getBoundMemoryTokens();
    return tokens?.accessToken ?? null;
  }

  /** Stable cache partition for the authenticated account; never a key or token. */
  async getUserId(): Promise<string | null> {
    const tokens = await this.getBoundMemoryTokens();
    if (tokens) return tokens.userId;
    return (await this.getBoundEnvelope())?.context.accountId ?? null;
  }

  /**
   * Rotate the access token via the refresh token and persist the new pair.
   * Returns the fresh access token, or null when there is no session or the
   * refresh is rejected (the caller then treats the request as unauthenticated).
   * Transient transport or throttling failures preserve the bound session and
   * are rethrown.
   */
  refreshAccessToken(): Promise<string | null> {
    return this.refreshAccessTokenUsing(this.keys).catch(error => {
      if (error instanceof SessionError && error.code === "not-authenticated") return null;
      throw error;
    });
  }

  private refreshAccessTokenUsing(keys: SessionKeys | null): Promise<string | null> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.sharedUnlockReceiverAbort?.abort();
    this.invalidateSharedUnlockSources();
    this.invalidateSharedUnlockSettings();
    const operation = this.rotateAccessToken(keys).finally(() => {
      if (this.refreshInFlight === operation) this.refreshInFlight = null;
    });
    this.refreshInFlight = operation;
    return operation;
  }

  private async rotateAccessToken(keys: SessionKeys | null): Promise<string | null> {
    const generation = this.captureLifecycleGeneration();
    await this.durableMutationTail;
    this.assertLifecycleGeneration(generation);
    const tokens = await this.getBoundMemoryTokens();
    if (!tokens || !keys) return null;
    const envelope = await this.getBoundEnvelope();
    if (!envelope) return null;
    let pendingCommitted = false;
    let pendingEnvelope: BrowserSessionEnvelope | null = null;

    try {
      // Write a sealed pending marker before contacting the rotation endpoint.
      // If the worker dies after the server rotates but before the replacement
      // envelope commits, the next unlock sees the marker and requires re-login.
      const pending = await this.sealDurablePayload(
        { state: "refresh-pending" },
        keys.masterKey,
        envelope.context,
      );
      pendingEnvelope = pending;
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(tokens.apiUrl);
      await this.setSealedSessionForGeneration(pending, generation);
      pendingCommitted = true;
      this.tokens = null;

      const auth = await this.authClient.refresh(tokens.refreshToken, tokens.apiUrl);
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(tokens.apiUrl);
      const replacementTokens: SessionTokens = {
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        // Refresh rotates credentials for the already-bound session. The
        // backend intentionally returns no duplicate account identity.
        userId: tokens.userId,
        apiUrl: tokens.apiUrl,
      };
      const replacement = await this.sealDurablePayload(
        { state: "active", ...replacementTokens, memberKeyVersion: keys.memberKeyVersion },
        keys.masterKey,
        envelope.context,
      );
      await this.setSealedSessionForGeneration(replacement, generation);
      this.assertApiUrl(tokens.apiUrl);
      this.tokens = replacementTokens;
      return auth.accessToken;
    } catch (error) {
      if (!this.isLifecycleCurrent(generation)) return null;
      if (!pendingCommitted) {
        if (pendingEnvelope) {
          await this.restoreSealedSessionIfMatches(
            pendingEnvelope,
            envelope,
            generation,
          );
        }
        throw error;
      }
      if (
        error instanceof SessionError
        && (error.code === "network" || error.code === "rate-limited")
        && pendingEnvelope
      ) {
        let restored = false;
        try {
          restored = await this.restoreSealedSessionIfMatches(
            pendingEnvelope,
            envelope,
            generation,
          );
        } catch {
          // Fall through to the fail-closed cleanup when durable recovery fails.
        }
        if (!this.isLifecycleCurrent(generation)) return null;
        if (restored) {
          this.tokens = tokens;
          throw error;
        }
      }
      // A pending marker means the durable session cannot be proven current.
      // Clear it before returning so neither old nor unpersisted rotated tokens
      // can be presented as a restorable session.
      this.beginLifecycleTermination();
      try {
        this.wipeKeys();
        this.autoLock.disarm();
        this.tokens = null;
        await this.runDurableMutation(() => this.store.clearAll());
        this.hooks.emitLocked({ userId: tokens.userId });
      } finally {
        this.endLifecycleTermination();
      }
      if (error instanceof SessionError && error.code === "invalid-credentials") {
        throw new SessionError("not-authenticated", "Session expired; sign in again");
      }
      return null;
    }
  }

  // ─── Login ────────────────────────────────────────────────────────────────

  /**
   * Extension connect v1 on a signed-out browser. Captured before the one-time
   * key is generated, so a manual sign-in, unlock or any session change cancels it.
   */
  async beginExtensionConnect(apiUrl: string, assertRouteCurrent: () => void): Promise<ExtensionConnectInstaller> {
    const generation = this.captureLifecycleGeneration();
    this.extensionConnectAbort?.abort();
    const abort = new AbortController();
    this.extensionConnectAbort = abort;
    const checkLocal = () => {
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
      if (abort.signal.aborted || this.loginInFlight || this.unlocksInFlight > 0 || this.pendingTotp
        || this.secretKey.active || this.keys || this.tokens) throw new SessionLifecycleChangedError();
    };
    const assertCurrent = () => { checkLocal(); assertRouteCurrent(); checkLocal(); };
    const release = () => {
      abort.abort();
      if (this.extensionConnectAbort === abort) this.extensionConnectAbort = null;
    };
    const assertSignedOut = async () => {
      assertCurrent();
      if (await this.getBoundEnvelope()) throw new SessionLifecycleChangedError();
      assertCurrent();
    };
    try {
      await assertSignedOut();
    } catch (error) {
      release();
      throw error;
    }
    let consumed = false;
    return {
      signal: abort.signal,
      assertCurrent,
      cancel: release,
      complete: async (opened) => {
        const { context, masterKey, accountSecret } = opened;
        let privateKey: SecretKeyHandle | null = null;
        let tokens: SessionTokens | null = null;
        let envelope: BrowserSessionEnvelope | null = null;
        let storedAccountSecret = false;
        let keys: SessionKeys | null = null;
        let trackedPrivateKey: SecretKeyHandle | null = null;
        this.trackInFlightKeyMaterial(masterKey);
        this.trackInFlightKeyMaterial(accountSecret);
        try {
          if (consumed) throw new SessionLifecycleChangedError();
          consumed = true;
          await assertSignedOut();
          // A Secret Key already kept for this account means a stored account, which is not a fresh install.
          const kept = await this.loadKeptAccountSecret({ accountId: context.accountId, apiUrl });
          if (kept) {
            wipe(kept);
            throw new SessionLifecycleChangedError();
          }
          assertCurrent();
          const response = await this.authClient.redeemExtensionConnectGrant(context.grantId, opened.grantSecret, apiUrl);
          tokens = redeemedTokens(response, apiUrl);
          privateKey = verifyExtensionConnectRedeem(context, response, masterKey);
          trackedPrivateKey = privateKey;
          this.trackInFlightKeyMaterial(privateKey);
          const { email, keyContext } = response as { email: unknown; keyContext: SharedUnlockKeyContext };
          if (typeof email !== "string" || !isMemberKeyVersion(keyContext.memberKeyVersion)) {
            throw new SessionError("network", "Extension connect response failed validation");
          }
          assertSecretKeyProfile({ profileId: keyContext.kdfProfileId, securityVersion: keyContext.securityVersion, kdfSalt: keyContext.kdfSalt });
          assertCurrent();
          storedAccountSecret = true;
          await this.keepAccountSecret({ accountId: context.accountId, apiUrl }, accountSecret);
          assertCurrent();
          const issuedAt = this.now();
          envelope = await this.sealDurablePayload({ state: "active", ...tokens, memberKeyVersion: keyContext.memberKeyVersion }, masterKey, {
            apiUrl, accountId: context.accountId, clientId: this.clientId,
            identitySecurityVersion: keyContext.securityVersion,
            minimumIdentitySecurityVersion: keyContext.minimumSecurityVersion,
            kdfProfileId: keyContext.kdfProfileId, kdfSalt: keyContext.kdfSalt,
            encryptedPrivateKey: keyContext.encryptedPrivateKey,
            issuedAt, expiresAt: issuedAt + this.durableSessionTtlMs,
          });
          const written = envelope;
          await this.runDurableMutation(async () => {
            assertCurrent();
            await this.store.setSealedSession(written);
            assertCurrent();
          });
          keys = { masterKey, privateKey, memberKeyVersion: keyContext.memberKeyVersion };
          privateKey = null;
          await this.setUnlocked(keys, context.accountId, generation, null, assertCurrent, tokens);
          if (this.keys !== keys || !this.isLifecycleCurrent(generation)) throw new SessionLifecycleChangedError();
          return { accountId: context.accountId, email };
        } catch (error) {
          if (keys && this.keys === keys) {
            this.wipeKeys();
            this.autoLock.disarm();
            try { this.hooks.emitLocked({ userId: context.accountId }); } catch { /* keys already erased */ }
          }
          if (tokens && this.tokens === tokens) this.tokens = null;
          if (envelope) {
            const written = envelope;
            await this.runDurableMutation(async () => {
              const current = await this.store.getSealedSession();
              if (current?.encodedSuitePayload === written.encodedSuitePayload) await this.store.clearSealedSession();
            });
          }
          if (storedAccountSecret) await this.accountSecrets.delete({ accountId: context.accountId, apiUrl }).catch(() => undefined);
          // The new lineage is this extension's alone; nothing else could revoke it.
          if (tokens) void this.authClient.logout(tokens.refreshToken, apiUrl);
          throw error;
        } finally {
          this.untrackInFlightKeyMaterial(masterKey);
          this.untrackInFlightKeyMaterial(accountSecret);
          if (trackedPrivateKey) this.untrackInFlightKeyMaterial(trackedPrivateKey);
          wipe(accountSecret);
          releaseKey(privateKey);
          if (!keys) releaseKey(masterKey);
          release();
        }
      },
    };
  }

  /**
   * Start email+password login through the canonical Identity KDF and either
   * finish or retain only the derived MK for a host-bound TOTP challenge. The
   * password stays on the client; only `authCredential` is sent.
   */
  async login(email: string, password: string): Promise<LoginResult> {
    this.beginManualLogin();
    try {
      return await this.performLogin(email, password);
    } finally {
      this.loginInFlight = false;
    }
  }

  private beginManualLogin(): void {
    if (this.loginInFlight) {
      throw new SessionError("network", "Another sign-in attempt is already in progress");
    }
    this.sharedUnlockAttempt += 1;
    this.invalidateSharedUnlockSources();
    this.invalidateSharedUnlockSettings();
    this.sharedUnlockReceiverAbort?.abort();
    this.sharedUnlockReceiverAbort = null;
    this.extensionConnectAbort?.abort();
    this.loginInFlight = true;
  }

  private async performLogin(email: string, password: string): Promise<LoginResult> {
    this.clearPendingTotp();
    const generation = this.captureLifecycleGeneration();
    const apiUrl = this.authClient.currentApiUrl();
    const bootstrap = await this.authClient.fetchLoginKdf(email, apiUrl);
    this.assertLifecycleGeneration(generation);
    this.assertApiUrl(apiUrl);
    assertSecretKeyProfile(bootstrap);
    const scope = { accountId: bootstrap.accountId, apiUrl };
    // Keep the account scope so a stale device Secret Key can be replaced after a failed sign-in.
    this.secretKey.require(scope);
    const accountSecret = this.secretKey.pendingSecret(scope)
      ?? await this.loadKeptAccountSecret(scope);
    try {
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
    } catch (error) {
      if (accountSecret) wipe(accountSecret);
      throw error;
    }
    if (!accountSecret) return { status: "secret-key-required" };
    let identity: Awaited<ReturnType<typeof deriveIdentityV2Keys>>;
    const salt = fromBase64Url(bootstrap.kdfSalt, 16);
    try {
      identity = await deriveIdentityV2Keys(password, accountSecret, bootstrap.accountId, salt);
    } catch (error) {
      wipe(salt);
      wipe(accountSecret);
      throw error;
    }
    this.trackInFlightKeyMaterial(identity.masterKey);
    this.trackInFlightKeyMaterial(identity.authCredential);
    let transferredMasterKey = false;
    let transferredAccountSecret = false;
    try {
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
      const response = await this.authClient.login({
        email,
        securityVersion: bootstrap.securityVersion,
        kdfProfileId: bootstrap.profileId,
        authCredential: toBase64Url(identity.authCredential),
      }, apiUrl);
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
      if (isTotpRequired(response)) {
        const pending: PendingTotpContext = {
          challengeToken: response.challengeToken,
          apiUrl,
          lifecycleGeneration: generation,
          bootstrap,
          masterKey: identity.masterKey,
          authCredential: identity.authCredential.slice(),
          accountSecret,
        };
        transferredAccountSecret = true;
        this.pendingTotp = pending;
        try {
          this.pendingTotpTimer = this.pendingTotpTimers.schedule(() => {
            this.pendingTotpTimer = null;
            if (this.pendingTotp !== pending) return;
            releaseKey(pending.masterKey);
            wipe(pending.authCredential);
            wipe(pending.accountSecret);
            this.pendingTotp = null;
          }, PENDING_TOTP_TTL_MS);
        } catch (error) {
          this.pendingTotp = null;
          wipe(pending.authCredential);
          wipe(pending.accountSecret);
          throw error;
        }
        transferredMasterKey = true;
        return { status: "totp-required", challengeToken: response.challengeToken };
      }
      transferredMasterKey = true;
      await this.establishSession(
        response,
        identity.masterKey,
        bootstrap,
        generation,
        apiUrl,
        identity.authCredential,
        accountSecret,
      );
      return { status: "unlocked" };
    } finally {
      this.untrackInFlightKeyMaterial(identity.masterKey);
      this.untrackInFlightKeyMaterial(identity.authCredential);
      wipe(salt);
      if (!transferredAccountSecret) wipe(accountSecret);
      wipe(identity.authCredential);
      if (!transferredMasterKey) releaseKey(identity.masterKey);
    }
  }

  /** Second factor: exchange the TOTP/recovery code, then establish the session. */
  async completeTotp(
    challengeToken: string,
    code: string,
  ): Promise<void> {
    // The password step has settled, but factor verification and session
    // establishment still own the manual-login exclusion through publication.
    this.beginManualLogin();
    try {
      await this.performTotpCompletion(challengeToken, code);
    } finally {
      this.loginInFlight = false;
    }
  }

  private async performTotpCompletion(challengeToken: string, code: string): Promise<void> {
    const pending = this.pendingTotp;
    const generation = this.captureLifecycleGeneration();
    if (
      pending === null
      || pending.challengeToken !== challengeToken
      || pending.lifecycleGeneration !== generation
      || pending.apiUrl !== this.authClient.currentApiUrl()
    ) {
      this.clearPendingTotp();
      throw new SessionError("network", "TOTP challenge is no longer valid");
    }
    const response = await this.authClient.totpLogin(
      challengeToken,
      code.trim(),
      pending.apiUrl,
    );
    this.assertLifecycleGeneration(generation);
    this.assertApiUrl(pending.apiUrl);
    if (this.pendingTotp !== pending) {
      throw new SessionError("network", "TOTP challenge expired during verification");
    }
    this.pendingTotp = null;
    this.cancelPendingTotpTimer();
    try {
      await this.establishSession(response, pending.masterKey, pending.bootstrap,
        generation, pending.apiUrl, pending.authCredential, pending.accountSecret);
    } finally {
      wipe(pending.authCredential);
      wipe(pending.accountSecret);
    }
  }

  cancelTotp(): void {
    this.clearPendingTotp();
  }

  private async establishSession(
    auth: AuthResponse,
    masterKey: SecretKeyHandle,
    bootstrap: LoginKdfBootstrap & { readonly accountId: string },
    generation: number,
    apiUrl: string,
    authCredential: Uint8Array,
    accountSecret: Uint8Array,
  ): Promise<void> {
    let handedToSession = false;
    let persistedEnvelope: BrowserSessionEnvelope | null = null;
    let privateKey: SecretKeyHandle | null = null;
    let trackedPrivateKey: SecretKeyHandle | null = null;
    this.trackInFlightKeyMaterial(masterKey);
    this.trackInFlightKeyMaterial(authCredential);
    let encryptedPrivateKey: Uint8Array | null = null;
    const accountRemovalGeneration = this.accountRemovalGeneration;
    let storedAccountSecretFor: string | null = null;
    try {
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
      const tokens: SessionTokens = {
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        userId: auth.userId,
        apiUrl,
      };

      const account = await this.authClient.getAccount(auth.accessToken, apiUrl);
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
      const memberKeyVersion = account.memberKeyVersion;
      if (!account.kdf || !account.encryptedPrivateKey || !isMemberKeyVersion(memberKeyVersion)) {
        // A password account always has this material; its absence means the
        // account isn't set up to unlock. Do not persist the new session.
        throw new SessionError(
          "no-account-material",
          "Account has no key material to unlock",
        );
      }
      this.assertAuthenticatedAccount(account, bootstrap, auth.userId);
      const material = {
        accountId: account.userId,
        kdf: {
          securityVersion: account.kdf.securityVersion,
          minimumSecurityVersion: account.kdf.minimumSecurityVersion,
          profileId: account.kdf.profileId,
          kdfSalt: account.kdf.kdfSalt,
        },
        encryptedPrivateKey: account.encryptedPrivateKey,
      };
      encryptedPrivateKey = fromBase64Url(account.encryptedPrivateKey, 4_096);
      try {
        privateKey = openAccountPrivateKeyHandle(encryptedPrivateKey, masterKey);
      } catch {
        throw new SessionError(
          "incorrect-password",
          "Account key material could not be opened",
        );
      }
      trackedPrivateKey = privateKey;
      this.trackInFlightKeyMaterial(privateKey);
      this.assertLifecycleGeneration(generation);
      // The private-key unwrap just proved this Secret Key for the account.
      try {
        storedAccountSecretFor = material.accountId;
        await this.keepAccountSecret({ accountId: material.accountId, apiUrl }, accountSecret);
      } catch {
        throw new SessionError("network", "Secret Key could not be kept on this browser");
      }
      this.secretKey.cancel();
      this.assertLifecycleGeneration(generation);

      const issuedAt = this.now();
      const context: BrowserSessionEnvelopeContext = {
        apiUrl,
        accountId: material.accountId,
        clientId: this.clientId,
        identitySecurityVersion: material.kdf.securityVersion,
        minimumIdentitySecurityVersion: material.kdf.minimumSecurityVersion,
        kdfProfileId: material.kdf.profileId,
        kdfSalt: material.kdf.kdfSalt,
        encryptedPrivateKey: material.encryptedPrivateKey,
        issuedAt,
        expiresAt: issuedAt + this.durableSessionTtlMs,
      };
      const envelope = await this.sealDurablePayload(
        { state: "active", ...tokens, memberKeyVersion },
        masterKey,
        context,
      );
      persistedEnvelope = envelope;
      await this.setSealedSessionForGeneration(envelope, generation);
      this.assertApiUrl(apiUrl);

      const limits = await this.prepareOwnSharing(tokens, account, authCredential, envelope, generation);
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);

      const keys = { masterKey, privateKey, memberKeyVersion };
      privateKey = null;
      handedToSession = true;
      this.tokens = tokens;
      await this.setUnlocked(keys, tokens.userId, generation, limits, undefined, undefined, limits?.checkpoint);
    } finally {
      this.untrackInFlightKeyMaterial(masterKey);
      this.untrackInFlightKeyMaterial(authCredential);
      if (trackedPrivateKey) this.untrackInFlightKeyMaterial(trackedPrivateKey);
      if (encryptedPrivateKey) wipe(encryptedPrivateKey);
      releaseKey(privateKey);
      if (!handedToSession) releaseKey(masterKey);
      if (!handedToSession && persistedEnvelope) {
        await this.clearSealedSessionForGeneration(persistedEnvelope, generation);
      }
      // An account removal that ran before this login published its session could
      // not name the account, so it is this login's job to forget the Secret Key.
      if (!handedToSession && storedAccountSecretFor && accountRemovalGeneration !== this.accountRemovalGeneration) {
        await this.forgetAccountSecret({ accountId: storedAccountSecretFor, apiUrl }).catch(() => undefined);
      }
    }
  }

  private assertAuthenticatedAccount(
    account: AccountResponse,
    bootstrap: LoginKdfBootstrap & { readonly accountId: string },
    authenticatedUserId: string,
  ): void {
    if (
      !account.kdf
      || account.userId !== authenticatedUserId
      || account.userId !== bootstrap.accountId
      || account.kdf.securityVersion !== bootstrap.securityVersion
      || account.kdf.minimumSecurityVersion > MAXIMUM_SECURITY_VERSION
      || account.kdf.profileId !== bootstrap.profileId
      || account.kdf.kdfSalt !== bootstrap.kdfSalt
    ) {
      throw new SessionError("unsupported-security", "Identity KDF state mismatch");
    }
  }

  // ─── Unlock (session locked, JWT may still be alive) ────────────────────────

  /** Re-derive keys for a locked session from cached material, via any source. */
  async unlock(source: UnlockSource): Promise<void> {
    this.sharedUnlockAttempt += 1;
    this.invalidateSharedUnlockSources();
    this.invalidateSharedUnlockSettings();
    this.sharedUnlockReceiverAbort?.abort();
    this.sharedUnlockReceiverAbort = null;
    this.extensionConnectAbort?.abort();
    this.unlocksInFlight += 1;
    try {
      await this.performUnlock(source);
    } finally {
      this.unlocksInFlight -= 1;
    }
  }

  private async performUnlock(source: UnlockSource): Promise<void> {
    const generation = this.captureLifecycleGeneration();
    const envelope = await this.getBoundEnvelope();
    this.assertLifecycleGeneration(generation);
    if (!envelope) {
      throw new SessionError("no-account-material", "No cached material to unlock");
    }
    const material = this.materialFromEnvelope(envelope);
    let manualProof: Uint8Array | null = null;
    const derived = await source.deriveKeys(material, proof => {
      this.assertLifecycleGeneration(generation);
      if (manualProof) throw new SessionLifecycleChangedError();
      manualProof = proof.slice();
      this.trackInFlightKeyMaterial(manualProof);
    }).catch(error => {
      if (manualProof) { wipe(manualProof); this.untrackInFlightKeyMaterial(manualProof); }
      throw error;
    });
    this.trackSessionKeys(derived);
    try {
      try {
        this.assertLifecycleGeneration(generation);
      } catch (error) {
        this.wipeSessionKeys(derived);
        throw error;
      }
      let tokens = await this.getBoundMemoryTokens();
      let memberKeyVersion = tokens ? this.boundMemberKeyVersion : null;
      if (!tokens || memberKeyVersion === null) {
        try {
          const payload = await this.openDurablePayload(envelope, derived.masterKey);
          this.assertLifecycleGeneration(generation);
          if (payload.state !== "active") {
            throw new SessionError(
              "not-authenticated",
              "Stored session refresh did not complete",
            );
          }
          const { state: _state, memberKeyVersion: sealedMemberKeyVersion, ...sealedTokens } = payload;
          tokens ??= sealedTokens;
          memberKeyVersion = sealedMemberKeyVersion;
        } catch (error) {
          this.wipeSessionKeys(derived);
          // Derivation succeeded, so the password is correct. Any failure after
          // that point is authenticated-envelope tamper, an interrupted refresh,
          // or an obsolete protocol. Delete only the envelope observed by this
          // operation; a newer lifecycle owns any replacement.
          await this.clearSealedSessionForGeneration(envelope, generation);
          this.tokens = null;
          if (error instanceof SessionLifecycleChangedError) throw error;
          throw new SessionError("not-authenticated", "Stored session is invalid");
        }
      }
      // The member key version comes from the authenticated account state sealed at sign-in.
      const keys: SessionKeys = { ...derived, memberKeyVersion };
      try {
        this.assertLifecycleGeneration(generation);
        if (tokens.userId !== envelope.context.accountId || tokens.apiUrl !== envelope.context.apiUrl) {
          throw new SessionError("not-authenticated", "Stored session binding is invalid");
        }
        this.tokens = tokens;
        if (manualProof) {
          await this.bindKeptAccountSecret(material);
          this.assertLifecycleGeneration(generation);
        }
        let limits: PreparedManualUnlock | null = null;
        if (manualProof && this.prepareManualUnlock) {
          try {
            let account: AccountResponse;
            try {
              account = await this.authClient.getAccount(tokens.accessToken, tokens.apiUrl);
            } catch (error) {
              if (!(error instanceof SessionError) || error.code !== "invalid-credentials") throw error;
              this.assertLifecycleGeneration(generation);
              this.assertApiUrl(tokens.apiUrl);
              // The password has opened the envelope, but keys are not published
              // yet. Reuse durable rotation before preparing this fresh proof.
              await this.refreshAccessTokenUsing(keys);
              this.assertLifecycleGeneration(generation);
              const refreshed = await this.getBoundMemoryTokens();
              if (!refreshed) throw new SessionLifecycleChangedError();
              tokens = refreshed;
              account = await this.authClient.getAccount(tokens.accessToken, tokens.apiUrl);
            }
            this.assertLifecycleGeneration(generation);
            this.assertApiUrl(tokens.apiUrl);
            limits = await this.prepareOwnSharing(tokens, account, manualProof, envelope, generation);
          } catch (error) {
            if (error instanceof SessionError && error.code === "not-authenticated") throw error;
            // Network/step-up failures stop sharing, not this own password unlock.
          }
        }
        this.assertLifecycleGeneration(generation);
        this.assertApiUrl(tokens.apiUrl);
        await this.setUnlocked(keys, tokens.userId, generation, limits, undefined, undefined, limits?.checkpoint);
      } catch (error) {
        if (this.keys !== keys) this.wipeSessionKeys(keys);
        throw error;
      }
    } finally {
      this.untrackSessionKeys(derived);
      if (manualProof) { wipe(manualProof); this.untrackInFlightKeyMaterial(manualProof); }
    }
  }

  /** The Secret Key this browser keeps for exactly this server. */
  private loadKeptAccountSecret(scope: SecretKeyScope): Promise<Uint8Array | null> {
    return this.unboundSecretOrigin() === new URL(scope.apiUrl).origin
      ? loadAccountSecretWithFallback(this.accountSecrets, scope)
      : loadDeviceAccountSecret(this.accountSecrets, scope);
  }

  private async keepAccountSecret(scope: SecretKeyScope, accountSecret: Uint8Array): Promise<void> {
    await this.accountSecrets.store(scope, accountSecret);
    await this.dropSecretWithoutOrigin(scope);
  }

  private async forgetAccountSecret(scope: SecretKeyScope): Promise<void> {
    await this.accountSecrets.delete(scope);
    await this.dropSecretWithoutOrigin(scope);
  }

  /** Leaves the older record alone when it belongs to another server that names the same account. */
  private async dropSecretWithoutOrigin(scope: SecretKeyScope): Promise<void> {
    const origin = this.unboundSecretOrigin();
    if (origin === null || origin === new URL(scope.apiUrl).origin) await this.accountSecrets.deleteWithoutOrigin(scope.accountId);
  }

  /** Best effort: a failed write keeps the older record for the next unlock. */
  private async bindKeptAccountSecret(scope: SecretKeyScope): Promise<void> {
    const accountRemovalGeneration = this.accountRemovalGeneration;
    await bindAccountSecretToOrigin(this.accountSecrets, scope)
      .then(() => this.dropSecretWithoutOrigin(scope)).catch(() => undefined);
    // An account removal that ran meanwhile must not be undone by this write.
    if (accountRemovalGeneration !== this.accountRemovalGeneration) {
      await this.forgetAccountSecret(scope).catch(() => undefined);
    }
  }

  private async prepareOwnSharing(tokens: SessionTokens, account: AccountResponse,
    authCredential: Uint8Array, envelope: BrowserSessionEnvelope, generation: number): Promise<PreparedManualUnlock | null> {
    if (!this.prepareManualUnlock) return null;
    const apiUrl = tokens.apiUrl;
    const attempt = this.sharedUnlockAttempt;
    const assertCurrent = () => {
      this.assertLifecycleGeneration(generation);
      this.assertApiUrl(apiUrl);
      if (attempt !== this.sharedUnlockAttempt) throw new SessionLifecycleChangedError();
    };
    try {
      assertCurrent();
      const policy = await this.getAutoLockPolicy();
      assertCurrent();
      const now = this.now(), idle = policyIdleMs(policy);
      // These are own Identity-session ceilings. Offline Vault access remains
      // independently bounded by each signed Vault lease; this grants none.
      const limits = { unlockedAtMs: now,
        idleDeadlineMs: Math.min(idle === null ? Infinity : now + idle, envelope.context.expiresAt),
        absoluteDeadlineMs: envelope.context.expiresAt, offlineDeadlineMs: envelope.context.expiresAt };
      const prepared = await this.prepareManualUnlock({ tokens, account, authCredential, limits, assertCurrent });
      assertCurrent();
      return prepared;
    } catch {
      return null;
    }
  }

  /** Convenience for the default master-password source. */
  unlockWithPassword(password: string): Promise<void> {
    return this.unlock(this.createPasswordUnlock(password));
  }

  private async setUnlocked(
    keys: SessionKeys,
    userId: string,
    generation: number,
    inherited: SessionUnlockLimits | null = null,
    assertCurrent?: () => void,
    ownTokens?: SessionTokens,
    checkpoint?: (effectiveDeadlineMs: number) => Promise<number>,
  ): Promise<void> {
    let published = false;
    try {
      this.assertLifecycleGeneration(generation);
      assertCurrent?.();
      const revision = this.policyRevision;
      const checkPolicy = () => {
        this.assertLifecycleGeneration(generation); assertCurrent?.();
        if (revision !== this.policyRevision) throw new SessionLifecycleChangedError();
      };
      await this.autoLockTail; checkPolicy();
      const record = await this.store.getAutoLock(); checkPolicy();
      const policy = record?.policy ?? DEFAULT_AUTO_LOCK_POLICY, unlockedAt = this.now();
      await this.serializeAutoLock(async () => {
        checkPolicy();
        await this.store.setAutoLock({ policy, lastActivityAt: unlockedAt }); checkPolicy();
      });
      checkPolicy();

      const localIdle = policyIdleMs(policy);
      let localDeadline = localIdle === null ? Infinity : unlockedAt + localIdle;
      if (checkpoint && inherited) {
        localDeadline = Math.min(localDeadline, await checkpoint(Math.min(localDeadline, unlockDeadline(inherited))));
        this.assertLifecycleGeneration(generation);
        assertCurrent?.();
        if (this.now() >= Math.min(localDeadline, unlockDeadline(inherited))) throw new SessionLifecycleChangedError();
      }
      checkPolicy();
      if (inherited && this.now() >= Math.min(localDeadline, unlockDeadline(inherited))) throw new SessionLifecycleChangedError();
      this.invalidateSharedUnlockSettings();
      this.wipeKeys();
      this.sharedUnlockLimits = inherited ? {
        unlockedAtMs: inherited.unlockedAtMs, idleDeadlineMs: inherited.idleDeadlineMs,
        absoluteDeadlineMs: inherited.absoluteDeadlineMs, offlineDeadlineMs: inherited.offlineDeadlineMs,
      } : null;
      this.sharedUnlockLocalDeadline = localDeadline;
      if (ownTokens) this.tokens = ownTokens;
      this.keyScope = { userId, apiUrl: (ownTokens ?? this.tokens)?.apiUrl ?? this.authClient.currentApiUrl() };
      this.keyInstalledAt = this.now();
      this.lastActivityAt = this.keyInstalledAt;
      this.keys = keys;
      this.boundMemberKeyVersion = keys.memberKeyVersion;
      published = true;
      this.autoLock.arm(policy, unlockedAt, inherited ? Math.min(unlockDeadline(inherited), localDeadline) : undefined);
      this.hooks.emitUnlocked({ userId });
      if (generation !== this.lifecycleGeneration) return;
      this.sync.requestSync("unlocked");
      if (generation !== this.lifecycleGeneration) return;
      void this.push.register(userId);
    } finally {
      if (!published) this.wipeSessionKeys(keys);
    }
  }

  // ─── Lock / logout ──────────────────────────────────────────────────────────

  /** Wipe key material and stop the idle timer; the sealed durable session survives. */
  async lock(reason?: "manual" | "idle"): Promise<void> {
    if (reason !== "idle" && this.keys && this.keyScope) {
      try { this.retireSharedUnlock?.({ ...this.keyScope }); }
      catch { /* Retirement observers cannot prevent key destruction. */ }
    }
    this.beginLifecycleTermination();
    const generation = this.lifecycleGeneration;
    try {
      const wasUnlocked = this.keys !== null;
      this.wipeKeys();
      this.autoLock.disarm();
      if (!wasUnlocked && reason !== "manual") return;
      const tokens = await this.getBoundMemoryTokens();
      const userId = tokens?.userId ?? (await this.getBoundEnvelope())?.context.accountId ?? null;
      // A refresh-pending envelope intentionally has no published tokens, but
      // surfaces must still observe the authoritative transition to locked.
      try {
        if (userId && reason === "manual") await this.recordManualClosing?.(userId, "lock");
        if (tokens && reason === "manual") await this.deliverClosing(tokens, generation);
      } finally {
        if (userId) this.hooks.emitLocked({ userId });
      }
    } finally {
      this.endLifecycleTermination();
    }
  }

  /**
   * Lock, revoke the refresh token server-side, and clear ALL session state.
   * Keeps this browser's Secret Key, so signing in here again needs only the password.
   */
  logout(reason?: "manual"): Promise<void> {
    return this.signOut(reason, false);
  }

  /** Signs out and deletes this browser's Secret Key. */
  removeAccountFromBrowser(): Promise<void> {
    this.accountRemovalGeneration += 1;
    return this.signOut("manual", true);
  }

  private async signOut(reason: "manual" | undefined, forgetAccountSecret: boolean): Promise<void> {
    // The session is still wiped, but an explicit removal must not report success while the key remains.
    let accountSecretRemovalError: unknown = null;
    this.sessionClearGeneration += 1;
    this.beginLifecycleTermination();
    const generation = this.lifecycleGeneration;
    try {
      this.wipeKeys();
      this.autoLock.disarm();
      const tokens = await this.getBoundMemoryTokens();
      const durable = tokens
        ? { accountId: tokens.userId, apiUrl: tokens.apiUrl }
        : (await this.getBoundEnvelope())?.context ?? null;
      const durableUserId = durable?.accountId ?? null;
      if (reason === "manual") this.tokens = null;
      try {
        if (durableUserId && reason === "manual") await this.recordManualClosing?.(durableUserId, "logout");
        if (tokens && reason === "manual") await this.deliverClosing(tokens, generation);
      } finally {
        if (tokens) {
          // Remote revocation is best-effort and pinned to the issuing host. Do
          // not let an unavailable old/self-hosted server block the authoritative
          // local wipe or a subsequent server change.
          void this.authClient.logout(tokens.refreshToken, tokens.apiUrl);
          void this.push.unregister(tokens.userId);
        }
        await this.runDurableMutation(() => this.store.clearAll());
        this.tokens = null;
        this.boundMemberKeyVersion = null;
        this.secretKey.cancel();
        if (durable && forgetAccountSecret) {
          try {
            await this.forgetAccountSecret(durable);
          } catch (error) {
            accountSecretRemovalError = error;
          }
        }
        if (durableUserId) this.hooks.emitLocked({ userId: durableUserId });
      }
    } finally {
      this.endLifecycleTermination();
    }
    if (accountSecretRemovalError) throw accountSecretRemovalError;
  }

  private async deliverClosing(tokens: SessionTokens, generation: number): Promise<void> {
    const check = () => {
      if (this.lifecycleGeneration !== generation) throw new SessionLifecycleChangedError();
      this.assertApiUrl(tokens.apiUrl);
    };
    check();
    await this.deliverManualClosing?.(tokens, check);
  }

  private wipeKeys(): void {
    this.keyInstalledAt = Infinity;
    this.lastActivityAt = -Infinity;
    this.keyScope = null;
    this.sharedUnlockLimits = null;
    this.sharedUnlockLocalDeadline = Infinity;
    if (!this.keys) return;
    this.wipeSessionKeys(this.keys);
    this.keys = null;
  }

  private wipeSessionKeys(keys: DerivedSessionKeys): void {
    releaseKey(keys.masterKey);
    releaseKey(keys.privateKey);
  }

  private async getBoundMemoryTokens(): Promise<SessionTokens | null> {
    const tokens = this.tokens;
    if (!tokens) return null;
    const envelope = await this.getBoundEnvelope();
    if (
      envelope
      && tokens.apiUrl === envelope.context.apiUrl
      && tokens.userId === envelope.context.accountId
    ) return tokens;
    this.tokens = null;
    return null;
  }

  private async getBoundEnvelope(): Promise<BrowserSessionEnvelope | null> {
    const envelope = await this.store.getSealedSession();
    if (!envelope) return null;
    const context = envelope.context;
    if (
      context.apiUrl !== this.authClient.currentApiUrl()
      || context.clientId !== this.clientId
      || !isSecretKeyProfile(context.identitySecurityVersion, context.kdfProfileId)
      || context.expiresAt <= this.now()
    ) {
      await this.invalidateBoundSession(context.accountId);
      return null;
    }
    return envelope;
  }

  private async invalidateBoundSession(userId: string): Promise<void> {
    this.sessionClearGeneration += 1;
    this.beginLifecycleTermination();
    try {
      this.wipeKeys();
      this.autoLock.disarm();
      this.tokens = null;
      this.boundMemberKeyVersion = null;
      try {
        await this.runDurableMutation(() => this.store.clearAll());
      } finally {
        // A failed storage cleanup cannot leave another extension surface
        // displaying decrypted state after the session became invalid.
        this.hooks.emitLocked({ userId });
      }
    } finally {
      this.endLifecycleTermination();
    }
  }

  private materialFromEnvelope(envelope: BrowserSessionEnvelope): AccountMaterial {
    return {
      accountId: envelope.context.accountId,
      apiUrl: envelope.context.apiUrl,
      kdf: {
        securityVersion: envelope.context.identitySecurityVersion,
        minimumSecurityVersion: envelope.context.minimumIdentitySecurityVersion,
        profileId: envelope.context.kdfProfileId,
        kdfSalt: envelope.context.kdfSalt,
      },
      encryptedPrivateKey: envelope.context.encryptedPrivateKey,
    };
  }

  private async sealDurablePayload(
    payload: DurableSessionPayload,
    masterKey: SecretKeyHandle,
    context: BrowserSessionEnvelopeContext,
  ): Promise<BrowserSessionEnvelope> {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    try {
      return await sealBrowserSessionEnvelope(bytes, masterKey, context, this.store.transportPolicy);
    } finally {
      wipe(bytes);
    }
  }

  private async openDurablePayload(
    envelope: BrowserSessionEnvelope,
    masterKey: SecretKeyHandle,
  ): Promise<DurableSessionPayload> {
    const bytes = await openBrowserSessionEnvelope(envelope, masterKey, { now: this.now, transportPolicy: this.store.transportPolicy });
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return this.parseDurablePayload(JSON.parse(decoded) as unknown, envelope.context);
    } finally {
      wipe(bytes);
    }
  }

  private parseDurablePayload(
    value: unknown,
    context: BrowserSessionEnvelopeContext,
  ): DurableSessionPayload {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("Durable session payload must be an object");
    }
    const input = value as Record<string, unknown>;
    if (input["state"] === "refresh-pending") {
      if (Object.keys(input).length !== 1) {
        throw new TypeError("Refresh-pending payload has unexpected fields");
      }
      return { state: "refresh-pending" };
    }
    const expected = ["accessToken", "apiUrl", "memberKeyVersion", "refreshToken", "state", "userId"].sort();
    const actual = Object.keys(input).sort();
    if (
      input["state"] !== "active"
      || actual.length !== expected.length
      || actual.some((key, index) => key !== expected[index])
    ) {
      throw new TypeError("Active durable session payload is invalid");
    }
    const accessToken = input["accessToken"];
    const refreshToken = input["refreshToken"];
    const userId = input["userId"];
    const apiUrl = input["apiUrl"];
    const memberKeyVersion = input["memberKeyVersion"];
    if (
      typeof accessToken !== "string"
      || accessToken.length === 0
      || accessToken.length > MAX_ACCESS_TOKEN_CHARS
      || typeof refreshToken !== "string"
      || refreshToken.length === 0
      || refreshToken.length > MAX_REFRESH_TOKEN_CHARS
      || userId !== context.accountId
      || apiUrl !== context.apiUrl
      || !isMemberKeyVersion(memberKeyVersion)
    ) {
      throw new TypeError("Durable session token binding is invalid");
    }
    return { state: "active", accessToken, refreshToken, userId, apiUrl, memberKeyVersion };
  }

  private beginLifecycleTermination(): void {
    this.clearPendingTotp();
    this.lifecycleTerminations += 1;
    this.lifecycleGeneration += 1;
    this.invalidateSharedUnlockSources();
    this.invalidateSharedUnlockSettings();
    this.sharedUnlockReceiverAbort?.abort();
    this.sharedUnlockReceiverAbort = null;
    this.wipeInFlightKeyMaterial();
    this.hooks.emitTerminating();
  }

  private clearPendingTotp(): void {
    this.cancelPendingTotpTimer();
    if (this.pendingTotp) {
      releaseKey(this.pendingTotp.masterKey);
      wipe(this.pendingTotp.authCredential);
      wipe(this.pendingTotp.accountSecret);
    }
    this.pendingTotp = null;
  }

  private cancelPendingTotpTimer(): void {
    if (this.pendingTotpTimer === null) return;
    this.pendingTotpTimers.cancel(this.pendingTotpTimer);
    this.pendingTotpTimer = null;
  }

  private endLifecycleTermination(): void {
    this.lifecycleTerminations -= 1;
  }

  private captureLifecycleGeneration(): number {
    this.assertLifecycleGeneration(this.lifecycleGeneration);
    return this.lifecycleGeneration;
  }

  private assertLifecycleGeneration(generation: number): void {
    if (
      this.lifecycleTerminations > 0
      || generation !== this.lifecycleGeneration
    ) {
      throw new SessionLifecycleChangedError();
    }
  }

  private isLifecycleCurrent(generation: number): boolean {
    return this.lifecycleTerminations === 0 && generation === this.lifecycleGeneration;
  }

  private trackInFlightKeyMaterial(value: Uint8Array | SecretKeyHandle): void {
    this.inFlightKeyMaterial.add(value);
  }

  private untrackInFlightKeyMaterial(value: Uint8Array | SecretKeyHandle): void {
    this.inFlightKeyMaterial.delete(value);
  }

  private trackSessionKeys(keys: DerivedSessionKeys): void {
    this.trackInFlightKeyMaterial(keys.masterKey);
    this.trackInFlightKeyMaterial(keys.privateKey);
  }

  private untrackSessionKeys(keys: DerivedSessionKeys): void {
    this.untrackInFlightKeyMaterial(keys.masterKey);
    this.untrackInFlightKeyMaterial(keys.privateKey);
  }

  private wipeInFlightKeyMaterial(): void {
    for (const value of this.inFlightKeyMaterial) {
      if (value instanceof Uint8Array) wipe(value); else releaseKey(value);
    }
    this.inFlightKeyMaterial.clear();
  }

  private async runDurableMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.durableMutationTail;
    let release!: () => void;
    this.durableMutationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private setSealedSessionForGeneration(
    envelope: BrowserSessionEnvelope,
    generation: number,
  ): Promise<void> {
    return this.runDurableMutation(async () => {
      this.assertLifecycleGeneration(generation);
      await this.store.setSealedSession(envelope);
      this.assertLifecycleGeneration(generation);
    });
  }

  private clearSealedSessionForGeneration(
    expected: BrowserSessionEnvelope,
    generation: number,
  ): Promise<void> {
    return this.runDurableMutation(async () => {
      if (!this.isLifecycleCurrent(generation)) return;
      const current = await this.store.getSealedSession();
      if (current?.encodedSuitePayload === expected.encodedSuitePayload) {
        await this.store.clearSealedSession();
      }
    });
  }

  private restoreSealedSessionIfMatches(
    expected: BrowserSessionEnvelope,
    replacement: BrowserSessionEnvelope,
    generation: number,
  ): Promise<boolean> {
    return this.runDurableMutation(async () => {
      this.assertLifecycleGeneration(generation);
      const current = await this.store.getSealedSession();
      if (current?.encodedSuitePayload === expected.encodedSuitePayload) {
        await this.store.setSealedSession(replacement);
        return true;
      }
      return false;
    });
  }

  private assertApiUrl(apiUrl: string): void {
    if (apiUrl !== this.authClient.currentApiUrl()) {
      throw new SessionLifecycleChangedError();
    }
  }

  // ─── Auto-lock ────────────────────────────────────────────────────────────

  /** Record user activity and push the idle deadline out (no-op while locked). */
  async touchActivity(observedAt?: number): Promise<void> {
    if (!this.getKeys()) return;
    const generation = this.captureLifecycleGeneration();
    const now = this.now(), at = observedAt ?? now;
    // A delayed popup event from before this key installation cannot renew a
    // new login/bootstrap. Queueing/retry also cannot manufacture a later time.
    if (!Number.isSafeInteger(at) || at > now || (observedAt !== undefined
      && (now - at > 5_000 || at <= this.keyInstalledAt)) || at <= this.lastActivityAt) return;
    // A replacement captured older idle limits; accepted own activity wins.
    this.sharedUnlockReceiverAbort?.abort();
    this.lastActivityAt = at;
    const revision = this.policyRevision;
    const current = () => this.isLifecycleCurrent(generation) && revision === this.policyRevision && at === this.lastActivityAt && this.getKeys();
    await this.autoLockTail;
    if (!current()) return;
    const record = await this.store.getAutoLock();
    if (!current()) return;
    const policy = record?.policy ?? DEFAULT_AUTO_LOCK_POLICY;
    await this.serializeAutoLock(async () => {
      if (current()) await this.store.setAutoLock({ policy, lastActivityAt: at });
    });
    if (!current()) return;
    if (this.sharedUnlockLimits) {
      const idle = policyIdleMs(policy);
      this.sharedUnlockLimits = {
        ...this.sharedUnlockLimits,
        idleDeadlineMs: Math.min(idle === null ? Infinity : at + idle,
          this.sharedUnlockLimits.absoluteDeadlineMs, this.sharedUnlockLimits.offlineDeadlineMs),
      };
    }
    this.autoLock.arm(policy, at, this.sharedUnlockLimits ? unlockDeadline(this.sharedUnlockLimits) : undefined);
    const idle = policyIdleMs(policy);
    this.sharedUnlockLocalDeadline = idle === null ? Infinity : at + idle;
    try { this.onOwnActivity?.(); } catch { /* Optional sharing cannot undo ordinary own activity. */ }
  }

  async getAutoLockPolicy(): Promise<AutoLockPolicy> {
    await this.autoLockTail;
    const record = await this.store.getAutoLock();
    return record?.policy ?? DEFAULT_AUTO_LOCK_POLICY;
  }

  private serializeAutoLock<T>(action: () => Promise<T>): Promise<T> {
    const result = this.autoLockTail.then(action);
    this.autoLockTail = result.then(() => {}, () => {});
    return result;
  }

  /** Changing settings may shorten current idle, but is not fresh activity. */
  async setAutoLockPolicy(policy: AutoLockPolicy): Promise<void> {
    this.policyRevision += 1;
    const at = Number.isFinite(this.lastActivityAt) ? this.lastActivityAt : this.now();
    let checkpoint: Promise<void> | undefined;
    if (this.getKeys()) {
      this.invalidateSharedUnlockSources();
      const idle = policyIdleMs(policy);
      this.sharedUnlockLocalDeadline = Math.min(this.sharedUnlockLocalDeadline, idle === null ? Infinity : at + idle);
      this.autoLock.arm(policy, at, Math.min(this.sharedUnlockLocalDeadline,
        this.sharedUnlockLimits ? unlockDeadline(this.sharedUnlockLimits) : Infinity));
      // Apply the tighter key-use limit and enqueue its denial before storage.
      // A later own input may renew idle under the newly persisted policy.
      if (this.getKeys()) {
        try { checkpoint = this.onOwnPolicyChanged?.(); } catch { /* Local limits already apply. */ }
      }
    }
    // Observe both failures immediately; metadata writes remain ordered across
    // input, settings and key installation without allowing stale policy writes.
    const results = await Promise.allSettled([
      this.serializeAutoLock(() => this.store.setAutoLock({ policy, lastActivityAt: at })),
      checkpoint ?? Promise.resolve(),
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
}
