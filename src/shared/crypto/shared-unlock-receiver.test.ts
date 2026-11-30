import { KEY_WRAPPER_SUITE } from "@palladin/crypto";
import { describe, expect, it } from "vitest";

import type { SessionKeys } from "../../background/session/types";
import { assertSameSharedUnlockKeys } from "./shared-unlock-receiver";

const own: SessionKeys = { masterKey: new Uint8Array(32).fill(1), privateKey: new Uint8Array(32).fill(2),
  memberKeySuiteId: KEY_WRAPPER_SUITE.active, memberKeyVersion: 2 };

describe("assertSameSharedUnlockKeys", () => {
  it("accepts the same account keys", async () => {
    await expect(assertSameSharedUnlockKeys({ ...own, masterKey: own.masterKey.slice(), privateKey: own.privateKey.slice() }, own))
      .resolves.toBeUndefined();
  });

  it.each([
    ["member key version", { memberKeyVersion: 1 }],
    ["member key suite", { memberKeySuiteId: KEY_WRAPPER_SUITE.legacy }],
    ["private key", { privateKey: new Uint8Array(32).fill(3) }],
  ] as const)("rejects a refresh with a different %s", async (_name, change) => {
    await expect(assertSameSharedUnlockKeys({ ...own, ...change }, own)).rejects.toThrow("Shared unlock account keys changed");
  });
});
