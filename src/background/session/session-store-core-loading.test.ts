import { masterKeyHandle } from '../../test/key-handles';
import { sealBrowserSessionEnvelope } from "@palladin/crypto";
import { describe, expect, it, vi } from "vitest";

import { SessionStore } from "./session-store";
import { FakeStorageArea } from "./test-support";

const core = vi.hoisted(() => {
  let ready = true;
  let release: () => void = () => undefined;
  return {
    get ready() { return ready; },
    startLoading() { ready = false; return new Promise<void>(resolve => { release = () => { ready = true; resolve(); }; }); },
    finish() { release(); },
  };
});
let loading: Promise<void> = Promise.resolve();

// The real core is initialized by the test setup, so emulate a worker that woke before its core loaded.
vi.mock("@shared/crypto/core", async (original) => ({
  ...await original<typeof import("@shared/crypto/core")>(),
  initCryptoCore: () => loading,
}));
vi.mock("@palladin/crypto", async (original) => {
  const actual = await original<typeof import("@palladin/crypto")>();
  return {
    ...actual,
    parseBrowserSessionEnvelope: (...args: Parameters<typeof actual.parseBrowserSessionEnvelope>) => {
      if (!core.ready) throw new Error("@palladin/crypto: await init() before using the core");
      return actual.parseBrowserSessionEnvelope(...args);
    },
  };
});

describe("SessionStore while the crypto core loads", () => {
  it("keeps the sealed session of a restarted worker and reads it once the core is ready", async () => {
    const sealed = await sealBrowserSessionEnvelope(new Uint8Array([1]), masterKeyHandle(new Uint8Array(32)), {
      apiUrl: "https://api.palladin.io",
      accountId: "00112233-4455-4677-8899-aabbccddeeff",
      clientId: "palladin-browser-extension-test-client",
      identitySecurityVersion: 1,
      minimumIdentitySecurityVersion: 1,
      kdfProfileId: "identity-argon2id-password-v1",
      kdfSalt: "AAECAwQFBgcICQoLDA0ODw",
      encryptedPrivateKey: "AQIDBA",
      issuedAt: 1_000,
      expiresAt: 2_000,
    });
    const area = new FakeStorageArea();
    await new SessionStore(area).setSealedSession(sealed);
    loading = core.startLoading();

    const read = new SessionStore(area).getSealedSession();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(area.keys()).toEqual(["palladin.session.sealed.v1"]);

    core.finish();
    expect(await read).toEqual(sealed);
    expect(area.keys()).toEqual(["palladin.session.sealed.v1"]);
  });
});
