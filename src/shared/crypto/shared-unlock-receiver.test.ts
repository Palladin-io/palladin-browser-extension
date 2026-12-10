import { testKeyHandle } from '../../test/key-handles';
import { describe, expect, it } from "vitest";

import type { SessionKeys } from "../../background/session/types";
import { assertSameSharedUnlockKeys } from "./shared-unlock-receiver";

const ownKeys = (masterKey = 1, privateKey = 2, memberKeyVersion = 2): SessionKeys => ({
  masterKey: testKeyHandle("master-key", new Uint8Array(32).fill(masterKey)),
  privateKey: testKeyHandle("member-private-key", new Uint8Array(32).fill(privateKey)), memberKeyVersion });
const own = ownKeys();

describe("assertSameSharedUnlockKeys", () => {
  it("accepts the same account keys", async () => {
    await expect(assertSameSharedUnlockKeys(ownKeys(), own)).resolves.toBeUndefined();
  });

  it.each([
    ["member key version", () => ownKeys(1, 2, 1)],
    ["master key", () => ownKeys(4)],
    ["private key", () => ownKeys(1, 3)],
  ] as const)("rejects a refresh with a different %s", async (_name, candidate) => {
    await expect(assertSameSharedUnlockKeys(candidate(), own)).rejects.toThrow("Shared unlock account keys changed");
  });
});
