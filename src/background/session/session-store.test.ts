import { masterKeyHandle } from '../../test/key-handles';
import {
  sealBrowserSessionEnvelope,
  type BrowserSessionEnvelopeContext,
} from "@palladin/crypto";
import { describe, expect, it } from "vitest";

import { SessionStore } from "./session-store";
import { FakeStorageArea } from "./test-support";

const SEALED_KEY = "palladin.session.sealed.v1";

const context: BrowserSessionEnvelopeContext = {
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
};

async function envelope() {
  return sealBrowserSessionEnvelope(
    new TextEncoder().encode('{"state":"refresh-pending"}'),
    masterKeyHandle(new Uint8Array(32).fill(0x41)),
    context,
  );
}

describe("SessionStore", () => {
  it('accepts HTTP ciphertext only for the independently approved active API', async () => {
    const area = new FakeStorageArea();
    const apiUrl = 'http://vault.example.test:8080/api';
    let approved = apiUrl;
    const store = new SessionStore(area, undefined, () => ({ allowHttpApiUrls: [approved] }));
    const sealed = await sealBrowserSessionEnvelope(new Uint8Array([1]), masterKeyHandle(new Uint8Array(32)),
      { ...context, apiUrl }, { allowHttpApiUrls: [apiUrl] });
    await store.setSealedSession(sealed);
    expect(await store.getSealedSession()).toEqual(sealed);
    approved = 'http://vault.example.test:8081/api';
    await expect(store.setSealedSession(sealed)).rejects.toThrow('approved HTTP');
    expect(await store.getSealedSession()).toBeNull();
    expect(area.keys()).toEqual([]);
  });

  it('keeps an approved HTTP envelope until a woken worker has loaded its connection policy', async () => {
    const area = new FakeStorageArea();
    const apiUrl = 'http://vault.example.test:8080/api';
    const sealed = await sealBrowserSessionEnvelope(new Uint8Array([1]), masterKeyHandle(new Uint8Array(32)),
      { ...context, apiUrl }, { allowHttpApiUrls: [apiUrl] });
    await area.set({ [SEALED_KEY]: sealed });
    let approved: string[] = [];
    let loadPolicy: () => void = () => undefined;
    const policyLoaded = new Promise<void>(resolve => { loadPolicy = () => { approved = [apiUrl]; resolve(); }; });
    const store = new SessionStore(area, undefined, () => ({ allowHttpApiUrls: approved }), () => policyLoaded);

    const read = store.getSealedSession();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(area.keys()).toEqual([SEALED_KEY]);
    loadPolicy();

    expect(await read).toEqual(sealed);
    expect(area.keys()).toEqual([SEALED_KEY]);
  });

  it("round-trips only a validated sealed session envelope", async () => {
    const area = new FakeStorageArea();
    const store = new SessionStore(area);
    const sealed = await envelope();

    await store.setSealedSession(sealed);

    expect(await store.getSealedSession()).toEqual(sealed);
    expect(area.keys()).toEqual([SEALED_KEY]);
    expect(JSON.stringify(await store.getSealedSession())).not.toContain("refreshToken");
  });

  it("deletes malformed durable state instead of trusting or migrating it", async () => {
    const area = new FakeStorageArea();
    await area.set({ [SEALED_KEY]: { protocolVersion: 0, refreshToken: "plaintext" } });
    const store = new SessionStore(area);

    expect(await store.getSealedSession()).toBeNull();
    expect(area.keys()).toEqual([]);
  });

  it("clearAll wipes durable and legacy session entries", async () => {
    const durable = new FakeStorageArea();
    const legacy = new FakeStorageArea();
    const store = new SessionStore(durable, legacy);
    await store.setSealedSession(await envelope());
    await store.setAutoLock({ policy: "4h", lastActivityAt: 5 });
    await legacy.set({
      "palladin.session.tokens": { accessToken: "a", refreshToken: "r" },
      "palladin.session.material": { encryptedPrivateKey: "e" },
      "palladin.session.keys": { masterKey: "forbidden" },
    });

    await store.clearAll();

    expect(durable.keys()).toHaveLength(0);
    expect(legacy.keys()).toHaveLength(0);
  });

  it("returns null for absent state", async () => {
    const store = new SessionStore(new FakeStorageArea());
    expect(await store.getSealedSession()).toBeNull();
    expect(await store.getAutoLock()).toBeNull();
  });
});
