import { beforeAll, describe, expect, it } from "vitest";
import {
  encryptWithKey, generateRecipientKeyPair, hashSharedUnlockKeyContext, IDENTITY_ACCOUNT_SECRET_PROFILE,
  IDENTITY_KDF_PROFILE_ID, randomBytes, toBase64Url, type SharedUnlockKeyContext,
} from "@palladin/crypto";
import { recoverSharedUnlockKeys } from "./shared-unlock-keys";
import { isReleased, testKeyHandle } from "../../test/key-handles";

const accountId = "11111111-1111-4111-8111-111111111111";
let masterKey: Uint8Array;
let privateKey: Uint8Array;
let descriptor: SharedUnlockKeyContext;
let digest: string;
beforeAll(async () => {
  masterKey = await randomBytes(32);
  const pair = await generateRecipientKeyPair(); privateKey = pair.privateKey;
  descriptor = {
    accountId, securityVersion: 2, minimumSecurityVersion: 2, kdfProfileId: IDENTITY_ACCOUNT_SECRET_PROFILE.id,
    kdfSalt: toBase64Url(await randomBytes(16)), credentialRevision: 2, privateKeyWrapRevision: 3,
    memberKeyVersion: 4, publicKey: toBase64Url(pair.publicKey),
    encryptedPrivateKey: toBase64Url(await encryptWithKey(privateKey, masterKey)),
  };
  digest = await hashSharedUnlockKeyContext(descriptor);
});

describe("shared unlock key recovery", () => {
  it("opens the wrapper and verifies the independently committed public key", async () => {
    const candidate = testKeyHandle("master-key", masterKey);
    const keys = await recoverSharedUnlockKeys(candidate, descriptor, accountId, digest, () => {});
    expect(keys.masterKey).toBe(candidate);
    expect(keys.privateKey.exportBytes()).toEqual(privateKey);
  });

  it("rejects a password-only account as upgrade-required", async () => {
    const candidate = testKeyHandle("master-key", masterKey);
    const v1 = { ...descriptor, securityVersion: 1, minimumSecurityVersion: 1, kdfProfileId: IDENTITY_KDF_PROFILE_ID };

    await expect(recoverSharedUnlockKeys(candidate, v1, accountId, await hashSharedUnlockKeyContext(v1), () => {}))
      .rejects.toMatchObject({ code: "upgrade-required" });
    expect(isReleased(candidate)).toBe(true);
  });

  it("rejects a committed member key that is not of the active suite", async () => {
    const candidate = testKeyHandle("master-key", masterKey);
    const legacyPublicKey = await randomBytes(32);
    const context = { ...descriptor, publicKey: toBase64Url(legacyPublicKey),
      encryptedPrivateKey: toBase64Url(await encryptWithKey(await randomBytes(32), masterKey)) };

    await expect(recoverSharedUnlockKeys(candidate, context, accountId, await hashSharedUnlockKeyContext(context), () => {})).rejects.toThrow();
    expect(isReleased(candidate)).toBe(true);
  });

  for (const variant of ["account", "digest", "wrapper", "public-key", "minimum-version", "profile"] as const) {
    it(`rejects ${variant} substitution and erases the supplied temporary MK`, async () => {
      const candidate = testKeyHandle("master-key", masterKey);
      const context = { ...descriptor };
      let expectedDigest = digest;
      let expectedAccountId = accountId;
      if (variant === "account") expectedAccountId = "22222222-2222-4222-8222-222222222222";
      if (variant === "digest") expectedDigest = toBase64Url(new Uint8Array(32));
      if (variant === "wrapper") context.encryptedPrivateKey = toBase64Url(new Uint8Array(72));
      if (variant === "public-key") {
        context.publicKey = toBase64Url((await generateRecipientKeyPair()).publicKey);
        expectedDigest = await hashSharedUnlockKeyContext(context);
      }
      if (variant === "minimum-version") {
        context.minimumSecurityVersion = 3;
        expectedDigest = await hashSharedUnlockKeyContext(context);
      }
      if (variant === "profile") context.kdfProfileId = "unknown";
      await expect(recoverSharedUnlockKeys(candidate, context, expectedAccountId, expectedDigest, () => {})).rejects.toThrow();
      expect(isReleased(candidate)).toBe(true);
    });
  }

  for (const checkpoint of [1, 2, 3, 4]) {
    it(`erases material when the lifecycle changes at checkpoint ${checkpoint}`, async () => {
      const candidate = testKeyHandle("master-key", masterKey); let count = 0;
      await expect(recoverSharedUnlockKeys(candidate, descriptor, accountId, digest, () => {
        if (++count === checkpoint) throw new Error("cancelled");
      })).rejects.toThrow("cancelled");
      expect(isReleased(candidate)).toBe(true);
    });
  }
});
