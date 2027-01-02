/**
 * Shared test doubles for the session suite: an in-memory `storage.session`, a
 * fake `chrome.alarms`, and a mock backend built from REAL crypto fixtures so the
 * login → unlock round-trip exercises the actual Identity KDF derivation and
 * authenticated private-key unwrap. Not a test file (no `.test.ts`), imported
 * by the specs.
 */

import {
  deriveIdentityV2Keys,
  fromBase64Url,
  generateAccountSecret,
  IDENTITY_ACCOUNT_SECRET_PROFILE,
  toBase64,
  toBase64Url,
  randomBytes,
  wipe,
} from "@palladin/crypto";
import { memberKeyFixture } from "../../test/key-handles";

import type { AlarmScheduler } from "./auto-lock";
import type { StorageArea } from "./session-store";
import type { FetchLike } from "./auth-client";
import { browserAccountSecretDevice, type AccountSecretDevice } from "./identity-profile";
import type { SecretKeyScope } from "./secret-key-enrollment";
import type { AccountMaterial } from "./types";

export const TEST_API_URL = "https://api.test";

/** In-memory stand-in for `chrome.storage.session` (structured values). */
export class FakeStorageArea implements StorageArea {
  private readonly map = new Map<string, unknown>();

  get(keys: string[]): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const key of keys) if (this.map.has(key)) out[key] = this.map.get(key);
    return Promise.resolve(out);
  }

  set(items: Record<string, unknown>): Promise<void> {
    // Round-trip through JSON to mimic chrome.storage's structured serialisation
    // (so a test can't accidentally rely on holding a live object reference).
    for (const [key, value] of Object.entries(items)) {
      this.map.set(key, JSON.parse(JSON.stringify(value)));
    }
    return Promise.resolve();
  }

  remove(keys: string[]): Promise<void> {
    for (const key of keys) this.map.delete(key);
    return Promise.resolve();
  }

  /** Test helper: raw view of what is persisted. */
  keys(): string[] {
    return [...this.map.keys()];
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  values(): unknown[] {
    return [...this.map.values()];
  }
}

interface CreatedAlarm {
  when?: number;
  delayInMinutes?: number;
}

/** Fake `chrome.alarms` that records scheduling and can fire on demand. */
export class FakeAlarms implements AlarmScheduler {
  readonly created = new Map<string, CreatedAlarm>();
  private listener: ((name: string) => void) | null = null;

  create(name: string, info: CreatedAlarm): void {
    this.created.set(name, info);
  }

  clear(name: string): Promise<boolean> {
    return Promise.resolve(this.created.delete(name));
  }

  /** Wire the AutoLock dispatcher so `fire` drives the real handler. */
  onFire(listener: (name: string) => void): void {
    this.listener = listener;
  }

  fire(name: string): void {
    this.listener?.(name);
  }

  whenFor(name: string): number | undefined {
    return this.created.get(name)?.when;
  }
}

export interface TestAccount {
  readonly email: string;
  readonly password: string;
  readonly accountId: string;
  readonly kdfSalt: string;
  readonly encryptedPrivateKey: string;
  readonly expectedAuthCredential: string;
  /** base64url of the member public key whose private key the unlock must recover. */
  readonly memberPublicKey: string;
  readonly profile: { readonly id: string; readonly securityVersion: number };
  /** The Secret Key the derivation needs. */
  readonly accountSecret: Uint8Array;
}

/** In-memory stand-in for the browser device wrapper; copies in and out like the real one. */
export class FakeAccountSecretDevice implements AccountSecretDevice {
  readonly secrets = new Map<string, Uint8Array>();
  load(scope: SecretKeyScope): Promise<Uint8Array | null> {
    const secret = this.secrets.get(this.key(scope));
    return Promise.resolve(secret ? secret.slice() : null);
  }
  store(scope: SecretKeyScope, accountSecret: Uint8Array): Promise<void> {
    this.secrets.set(this.key(scope), accountSecret.slice());
    return Promise.resolve();
  }
  delete(scope: SecretKeyScope): Promise<void> {
    this.secrets.delete(this.key(scope));
    return Promise.resolve();
  }
  loadWithoutOrigin(): Promise<Uint8Array | null> {
    return Promise.resolve(null);
  }
  deleteWithoutOrigin(): Promise<void> {
    return Promise.resolve();
  }
  private key({ accountId, apiUrl }: SecretKeyScope): string {
    return `${new URL(apiUrl).origin} ${accountId}`;
  }
}

export function secretKeyScope(account: Pick<TestAccount, "accountId">, apiUrl = TEST_API_URL): SecretKeyScope {
  return { accountId: account.accountId, apiUrl };
}

export function accountMaterial(account: TestAccount): AccountMaterial {
  return {
    ...secretKeyScope(account),
    kdf: {
      securityVersion: account.profile.securityVersion,
      minimumSecurityVersion: account.profile.securityVersion,
      profileId: account.profile.id,
      kdfSalt: account.kdfSalt,
    },
    encryptedPrivateKey: account.encryptedPrivateKey,
  };
}

/**
 * Build a Secret Key fixture account with real salts, X-Wing member key, wrapped
 * private key and authHash. Its Secret Key is also kept in this browser's
 * device wrapper (fake IndexedDB in tests), as after a completed sign-in.
 */
export async function buildTestAccount(
  email = "user@palladin.test",
  password = "correct horse battery staple",
  secret?: Uint8Array,
): Promise<TestAccount> {
  const accountId = "00112233-4455-4677-8899-aabbccddeeff";
  const accountSecret = secret ?? await generateAccountSecret();
  await browserAccountSecretDevice.store({ accountId, apiUrl: TEST_API_URL }, accountSecret);
  const kdfSalt = await randomBytes(16);
  const identity = await deriveIdentityV2Keys(password, accountSecret, accountId, kdfSalt);
  const member = await memberKeyFixture(1, identity.masterKey);
  member.handles[0]!.free();
  const encryptedPrivateKey = toBase64Url(member.sealed);
  const expectedAuthCredential = toBase64Url(identity.authCredential);
  const encodedKdfSalt = toBase64Url(kdfSalt);
  wipe(identity.authCredential);
  identity.masterKey.free();
  wipe(member.sealed);
  wipe(kdfSalt);
  return {
    email,
    password,
    accountId,
    kdfSalt: encodedKdfSalt,
    encryptedPrivateKey,
    expectedAuthCredential,
    memberPublicKey: toBase64Url(member.publicKey),
    profile: { id: IDENTITY_ACCOUNT_SECRET_PROFILE.id, securityVersion: IDENTITY_ACCOUNT_SECRET_PROFILE.securityVersion },
    accountSecret: accountSecret.slice(),
  };
}

/** Puts the Secret Key back on this browser after an earlier test signed out. */
export function keepAccountSecretOnDevice(account: TestAccount, apiUrl = TEST_API_URL): Promise<void> {
  return browserAccountSecretDevice.store(secretKeyScope(account, apiUrl), account.accountSecret);
}

export interface MockBackendOptions {
  totpRequired?: boolean;
  totpCode?: string;
  totpRateLimited?: boolean;
  unknownEmail?: string;
  logoutResponse?: Promise<Response>;
  memberKeyVersion?: number | null;
}

const PSEUDO_ACCOUNT_ID = "ffeeddcc-bbaa-4a99-8877-665544332211";

export interface MockBackend {
  fetch: FetchLike;
  calls: string[];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Mock backend implementing the auth + account endpoints against a fixture
 * account. Wrong `authCredential` → 401 (wrong password at login); everything else
 * mirrors the real contract used by the web panel.
 */
export function mockBackend(
  account: TestAccount,
  options: MockBackendOptions = {},
): MockBackend {
  const calls: string[] = [];
  const totpCode = options.totpCode ?? "123456";
  const authResponse = {
    accessToken: "access-token-1",
    refreshToken: "refresh-token-1",
    userId: account.accountId,
    isOnboarded: true,
    emailVerified: true,
  } as const;
  const doFetch: FetchLike = (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push(url);

    if (url.endsWith("/api/auth/login/salt")) {
      if (Object.keys(body).join() !== "email") return Promise.resolve(json(null, 400));
      return Promise.resolve(json({
        accountId: body["email"] === options.unknownEmail ? PSEUDO_ACCOUNT_ID : account.accountId,
        profileId: account.profile.id,
        securityVersion: account.profile.securityVersion,
        kdfSalt: account.kdfSalt,
        memoryKiB: IDENTITY_ACCOUNT_SECRET_PROFILE.memoryKiB,
        iterations: IDENTITY_ACCOUNT_SECRET_PROFILE.iterations,
        parallelism: IDENTITY_ACCOUNT_SECRET_PROFILE.parallelism,
      }));
    }
    if (url.endsWith("/api/auth/login")) {
      if (
        body["email"] === options.unknownEmail
        || body["authCredential"] !== account.expectedAuthCredential
        || body["securityVersion"] !== account.profile.securityVersion
        || body["kdfProfileId"] !== account.profile.id
      ) return Promise.resolve(json(null, 401));
      if (options.totpRequired) {
        return Promise.resolve(json({ totpRequired: true, challengeToken: "challenge-1" }));
      }
      return Promise.resolve(json(authResponse));
    }
    if (url.endsWith("/api/auth/login/totp")) {
      if (options.totpRateLimited) {
        return Promise.resolve(new Response(null, {
          status: 429,
          headers: { "retry-after": "60" },
        }));
      }
      if (body["code"] !== totpCode) return Promise.resolve(json(null, 401));
      return Promise.resolve(json(authResponse));
    }
    if (url.endsWith("/api/auth/refresh")) {
      return Promise.resolve(json({
        accessToken: authResponse.accessToken,
        refreshToken: authResponse.refreshToken,
      }));
    }
    if (url.endsWith("/api/auth/logout")) {
      return options.logoutResponse ?? Promise.resolve(json(null, 204));
    }
    if (url.endsWith("/api/account")) {
      return Promise.resolve(
        json({
          userId: account.accountId,
          email: account.email,
          kdf: {
            securityVersion: account.profile.securityVersion,
            minimumSecurityVersion: account.profile.securityVersion,
            profileId: account.profile.id,
            kdfSalt: account.kdfSalt,
            credentialRevision: 1,
            privateKeyWrapRevision: 1,
            deviceWrapperMetadata: null,
          },
          encryptedPrivateKey: account.encryptedPrivateKey,
          memberKeyVersion: options.memberKeyVersion === undefined ? 1 : options.memberKeyVersion,
        }),
      );
    }
    return Promise.resolve(json(null, 404));
  };
  return { fetch: doFetch, calls };
}

export { fromBase64Url, toBase64 };
