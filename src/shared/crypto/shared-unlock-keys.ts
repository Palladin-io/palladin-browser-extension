import {
  deriveRecipientPublicKey, fromBase64Url, hashSharedUnlockKeyContext, KEY_WRAPPER_SUITE, openAccountPrivateKeyHandle, toBase64Url, wipe,
  type SecretKeyHandle, type SharedUnlockKeyContext,
} from "@palladin/crypto";
import { releaseKey } from "./core";
import { assertSecretKeyProfile } from "../../background/session/identity-profile";
import type { SessionKeys } from "../../background/session/types";

/**
 * Identity's descriptor and the operation commitment are independent of the peer
 * envelope. Owns the supplied temporary MK on entry, including every failure.
 * Browser/lifecycle authority stays with the caller's synchronous fence.
 */
export async function recoverSharedUnlockKeys(
  masterKey: SecretKeyHandle,
  descriptor: SharedUnlockKeyContext,
  expectedAccountId: string,
  expectedDigest: string,
  assertCurrent: () => void,
): Promise<SessionKeys> {
  try {
    const privateKey = await recoverSharedUnlockPrivateKey(masterKey, descriptor, expectedAccountId, expectedDigest, assertCurrent);
    return { masterKey, privateKey, memberKeyVersion: descriptor.memberKeyVersion };
  } catch (error) {
    releaseKey(masterKey);
    throw error;
  }
}

/** The committed member private key under a borrowed MK; the caller owns the returned handle. */
export async function recoverSharedUnlockPrivateKey(
  masterKey: SecretKeyHandle,
  descriptor: SharedUnlockKeyContext,
  expectedAccountId: string,
  expectedDigest: string,
  assertCurrent: () => void,
): Promise<SecretKeyHandle> {
  const context = { ...descriptor };
  let privateKey: SecretKeyHandle | null = null;
  let ciphertext: Uint8Array | null = null;
  let publicKey: Uint8Array | null = null;
  let recovered = false;
  try {
    assertCurrent();
    if (context.accountId !== expectedAccountId || masterKey.kind !== "master-key") throw new Error("Shared unlock key binding failed");
    assertSecretKeyProfile({
      profileId: context.kdfProfileId, securityVersion: context.securityVersion, kdfSalt: context.kdfSalt,
    });
    if (context.minimumSecurityVersion > context.securityVersion
      || !Number.isInteger(context.memberKeyVersion) || context.memberKeyVersion < 1) {
      throw new Error("Unsupported shared unlock key context");
    }
    const digest = await hashSharedUnlockKeyContext(context);
    assertCurrent();
    if (digest !== expectedDigest) throw new Error("Shared unlock key commitment failed");
    ciphertext = fromBase64Url(context.encryptedPrivateKey, 4096);
    privateKey = openAccountPrivateKeyHandle(ciphertext, masterKey);
    assertCurrent();
    publicKey = await deriveRecipientPublicKey(KEY_WRAPPER_SUITE.active, privateKey);
    if (toBase64Url(publicKey) !== context.publicKey) throw new Error("Shared unlock member key binding failed");
    assertCurrent();
    recovered = true;
    return privateKey;
  } finally {
    if (ciphertext) wipe(ciphertext);
    if (publicKey) wipe(publicKey);
    if (!recovered) releaseKey(privateKey);
  }
}
