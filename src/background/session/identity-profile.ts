import {
  deleteAccountSecretFromDevice,
  IDENTITY_ACCOUNT_SECRET_PROFILE,
  identityKdfProfileVersion,
  loadAccountSecretFromDevice,
  storeAccountSecretOnDevice,
} from "@palladin/crypto";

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
  let version: number;
  try {
    version = identityKdfProfileVersion({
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
  if (version !== IDENTITY_ACCOUNT_SECRET_PROFILE.securityVersion) {
    throw new SessionError("upgrade-required", "Password-only accounts are no longer supported");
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
 */
export interface AccountSecretDevice {
  load(accountId: string): Promise<Uint8Array | null>;
  store(accountId: string, accountSecret: Uint8Array): Promise<void>;
  delete(accountId: string): Promise<void>;
}

export const browserAccountSecretDevice: AccountSecretDevice = {
  load: loadAccountSecretFromDevice,
  store: storeAccountSecretOnDevice,
  delete: deleteAccountSecretFromDevice,
};

/** An unreadable wrapper is treated as absent: the user re-provides the Secret Key. */
export async function loadDeviceAccountSecret(
  device: AccountSecretDevice,
  accountId: string,
): Promise<Uint8Array | null> {
  try {
    return await device.load(accountId);
  } catch {
    return null;
  }
}
