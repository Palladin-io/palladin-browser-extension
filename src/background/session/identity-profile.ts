import {
  deleteAccountSecretFromDevice,
  encodeUtf8,
  IDENTITY_ACCOUNT_SECRET_PROFILE,
  IDENTITY_KDF_PROFILE,
  identityKdfProfileVersion,
  loadAccountSecretFromDevice,
  sha256Digest,
  storeAccountSecretOnDevice,
  wipe,
} from "@palladin/crypto";
import { initCryptoCore } from "@shared/crypto/core";

import type { SecretKeyScope } from "./secret-key-enrollment";
import { SessionError } from "./types";

export const MAXIMUM_SECURITY_VERSION = IDENTITY_ACCOUNT_SECRET_PROFILE.securityVersion;

/**
 * Only the Secret Key profile (security version 2) derives. A password-only v1
 * account is no longer supported and fails closed as `upgrade-required`;
 * anything else is `unsupported-security`. Both fail before the KDF runs.
 * Missing Argon2id parameters take the registered values, because cached
 * session material stores only the profile identity.
 */
export function assertSecretKeyProfile(metadata: {
  readonly profileId: string;
  readonly securityVersion: number;
  readonly kdfSalt: string;
  readonly memoryKiB?: number;
  readonly iterations?: number;
  readonly parallelism?: number;
}): void {
  if (metadata.securityVersion === IDENTITY_KDF_PROFILE.securityVersion) {
    throw new SessionError("upgrade-required", "Password-only accounts are no longer supported");
  }
  try {
    identityKdfProfileVersion({
      profileId: metadata.profileId,
      securityVersion: metadata.securityVersion,
      kdfSalt: metadata.kdfSalt,
      memoryKiB: metadata.memoryKiB ?? IDENTITY_ACCOUNT_SECRET_PROFILE.memoryKiB,
      iterations: metadata.iterations ?? IDENTITY_ACCOUNT_SECRET_PROFILE.iterations,
      parallelism: metadata.parallelism ?? IDENTITY_ACCOUNT_SECRET_PROFILE.parallelism,
    });
  } catch {
    throw new SessionError("unsupported-security", "Unsupported Identity KDF profile");
  }
}

export function isSecretKeyProfile(securityVersion: number, profileId: string): boolean {
  return securityVersion === IDENTITY_ACCOUNT_SECRET_PROFILE.securityVersion
    && profileId === IDENTITY_ACCOUNT_SECRET_PROFILE.id;
}

/**
 * The Secret Key (Identity v2 Account Secret) on this browser. It is the one
 * explicit persistence exception: AES-GCM ciphertext under a non-extractable
 * WebCrypto key in the extension-origin IndexedDB. On its own it opens nothing.
 *
 * A server names the account ID in its anonymous login bootstrap, so the record
 * is addressed by the enrolling API origin as well: another server can never
 * obtain a login credential derived from it.
 */
export interface AccountSecretDevice {
  load(scope: SecretKeyScope): Promise<Uint8Array | null>;
  /** Also drops the account's record without an origin, which this one replaces. */
  store(scope: SecretKeyScope, accountSecret: Uint8Array): Promise<void>;
  /** Also drops the account's record without an origin. */
  delete(scope: SecretKeyScope): Promise<void>;
  /** A record written before origins were kept. It does not say which server it belongs to. */
  loadWithoutOrigin(accountId: string): Promise<Uint8Array | null>;
}

/**
 * The shared device wrapper keys and authenticates a record by one UUID only. A
 * UUIDv8 digest of origin and account ID puts both into the key and the AAD.
 */
async function deviceRecordId({ accountId, apiUrl }: SecretKeyScope): Promise<string> {
  await initCryptoCore();
  const digest = sha256Digest(encodeUtf8(`palladin.extension.account-secret.v1\n${new URL(apiUrl).origin}\n${accountId}`));
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

export const browserAccountSecretDevice: AccountSecretDevice = {
  load: async (scope) => loadAccountSecretFromDevice(await deviceRecordId(scope)),
  store: async (scope, accountSecret) => {
    await storeAccountSecretOnDevice(await deviceRecordId(scope), accountSecret);
    await deleteAccountSecretFromDevice(scope.accountId);
  },
  delete: async (scope) => {
    await deleteAccountSecretFromDevice(await deviceRecordId(scope));
    await deleteAccountSecretFromDevice(scope.accountId);
  },
  loadWithoutOrigin: loadAccountSecretFromDevice,
};

/** An unreadable wrapper is treated as absent: the user re-provides the Secret Key. */
export async function loadDeviceAccountSecret(
  device: AccountSecretDevice,
  scope: SecretKeyScope,
): Promise<Uint8Array | null> {
  try {
    return await device.load(scope);
  } catch {
    return null;
  }
}

/**
 * Falls back to a record without an origin. Only for a local unlock, which sends
 * nothing before the private-key unwrap proves the Secret Key, or for a login to
 * the one server that record can belong to.
 */
export async function loadAccountSecretWithFallback(
  device: AccountSecretDevice,
  scope: SecretKeyScope,
): Promise<Uint8Array | null> {
  return await loadDeviceAccountSecret(device, scope)
    ?? await device.loadWithoutOrigin(scope.accountId).catch(() => null);
}

/** Binds a record without an origin to the server whose stored session it has just unlocked. */
export async function bindAccountSecretToOrigin(device: AccountSecretDevice, scope: SecretKeyScope): Promise<void> {
  const bound = await loadDeviceAccountSecret(device, scope);
  if (bound) {
    wipe(bound);
    return;
  }
  const accountSecret = await device.loadWithoutOrigin(scope.accountId);
  if (!accountSecret) return;
  try {
    await device.store(scope, accountSecret);
  } finally {
    wipe(accountSecret);
  }
}
