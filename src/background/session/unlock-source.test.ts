import { isReleased, memberPublicKey } from '../../test/key-handles';
import * as crypto from "@palladin/crypto";
import { describe, expect, it, vi } from "vitest";

import { MasterPasswordUnlock, NotImplementedError, RuntimeUnlock } from "./unlock-source";
import { SessionError } from "./types";
import { accountMaterial, buildTestAccount } from "./test-support";

vi.mock("@palladin/crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@palladin/crypto")>();
  return {
    ...actual,
    deriveIdentityV2Keys: vi.fn(actual.deriveIdentityV2Keys),
    openAccountPrivateKeyHandle: vi.fn(actual.openAccountPrivateKeyHandle),
  };
});

describe("MasterPasswordUnlock", () => {
  it("derives keys from the correct password", async () => {
    const account = await buildTestAccount();
    const keys = await new MasterPasswordUnlock(account.password)
      .deriveKeys(accountMaterial(account));
    expect(keys.masterKey.kind).toBe("master-key");
    expect(keys.privateKey.kind).toBe("member-private-key");
    expect(await memberPublicKey(keys.privateKey)).toBe(account.memberPublicKey);
  }, 15_000);

  it("preserves cancellation after unwrap and wipes all derived material", async () => {
    const account = await buildTestAccount();
    const derive = vi.mocked(crypto.deriveIdentityV2Keys).mockClear();
    const decrypt = vi.mocked(crypto.openAccountPrivateKeyHandle).mockClear();
    const cancelled = new SessionError("not-authenticated", "Session changed");
    try {
      await expect(new MasterPasswordUnlock(account.password).deriveKeys(
        accountMaterial(account),
        () => { throw cancelled; },
      )).rejects.toBe(cancelled);

      const identity = await derive.mock.results[0]!.value;
      const privateKey = decrypt.mock.results[0]!.value as crypto.SecretKeyHandle;
      expect(isReleased(identity.masterKey)).toBe(true);
      expect(isReleased(privateKey)).toBe(true);
      for (const buffer of [identity.authCredential, derive.mock.calls[0]![1], derive.mock.calls[0]![3], decrypt.mock.calls[0]![0]]) {
        expect(buffer).toEqual(new Uint8Array(buffer.length));
      }
    } finally {
      derive.mockClear();
      decrypt.mockClear();
    }
  }, 15_000);

  it("throws a typed incorrect-password error on a wrong password", async () => {
    const account = await buildTestAccount();
    await expect(
      new MasterPasswordUnlock("wrong").deriveKeys(accountMaterial(account)),
    ).rejects.toMatchObject({
      code: "incorrect-password",
      name: SessionError.name,
    });
  }, 15_000);
});

describe("RuntimeUnlock (E2 slot)", () => {
  it("is reserved and not implemented yet", async () => {
    await expect(
      new RuntimeUnlock().deriveKeys({
        accountId: "00112233-4455-4677-8899-aabbccddeeff",
        apiUrl: "https://api.test",
        kdf: {
          securityVersion: 1,
          minimumSecurityVersion: 1,
          profileId: "identity-argon2id-password-v1",
          kdfSalt: "AAECAwQFBgcICQoLDA0ODw",
        },
        encryptedPrivateKey: "e",
      }),
    ).rejects.toBeInstanceOf(NotImplementedError);
  });
});
