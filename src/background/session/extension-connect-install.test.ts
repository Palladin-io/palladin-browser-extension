import {
  createExtensionConnectRecipient,
  hashSharedUnlockKeyContext,
  IDENTITY_ACCOUNT_SECRET_PROFILE,
  randomBytes,
  sealExtensionConnectMaterial,
  toBase64Url,
  type ExtensionConnectContext,
  type ExtensionConnectOpened,
  type SharedUnlockKeyContext,
} from "@palladin/crypto";
import { sealExtensionConnectGrantWithRandomness } from "@palladin/crypto-testing";
import { describe, expect, it, vi } from "vitest";

import { masterKeyHandle, memberKeyFixture } from "../../test/key-handles";
import rawVectors from "../extension-connect/fixtures/extension-connect-v1.json";
import { AuthClient } from "./auth-client";
import { AutoLock } from "./auto-lock";
import { SessionManager } from "./session-manager";
import { SessionStore } from "./session-store";
import { FakeAccountSecretDevice, FakeAlarms, FakeStorageArea } from "./test-support";

const vectorContext = (rawVectors as unknown as { positive: { issue: { response: { context: ExtensionConnectContext } } } })
  .positive.issue.response.context;
const API = vectorContext.apiOrigin;
const ACCOUNT = vectorContext.accountId;
const SCOPE = { accountId: ACCOUNT, apiUrl: API };

/** The panel and Identity halves of one transfer, sealed to a fresh extension recipient. */
async function transfer() {
  const masterKey = masterKeyHandle(await randomBytes(32));
  const member = await memberKeyFixture(1, masterKey);
  const keyContext: SharedUnlockKeyContext = {
    accountId: ACCOUNT, securityVersion: IDENTITY_ACCOUNT_SECRET_PROFILE.securityVersion,
    minimumSecurityVersion: IDENTITY_ACCOUNT_SECRET_PROFILE.securityVersion, kdfProfileId: IDENTITY_ACCOUNT_SECRET_PROFILE.id,
    kdfSalt: toBase64Url(await randomBytes(16)), credentialRevision: 1, privateKeyWrapRevision: 1, memberKeyVersion: 3,
    publicKey: toBase64Url(member.publicKey), encryptedPrivateKey: toBase64Url(member.sealed),
  };
  const recipient = await createExtensionConnectRecipient();
  const context = { ...vectorContext, connectNonce: recipient.request.connectNonce, keyContextDigest: await hashSharedUnlockKeyContext(keyContext) };
  const grantSecret = await randomBytes(32);
  const grant = sealExtensionConnectGrantWithRandomness(context, recipient.request.recipientPublicKey, grantSecret, await randomBytes(64));
  const accountSecret = await randomBytes(32);
  const envelope = await sealExtensionConnectMaterial({
    authority: { apiOrigin: context.apiOrigin, webOrigin: context.webOrigin, extensionId: context.extensionId,
      accountId: context.accountId, organizationId: context.organizationId },
    request: recipient.request, issued: { context, ...grant }, masterKey, accountSecret,
  });
  const opened = await recipient.open({ type: "offer", envelope }, { apiOrigin: context.apiOrigin, webOrigin: context.webOrigin,
    senderOrigin: context.webOrigin, extensionId: context.extensionId, declinedAccountId: null });
  const redeemed = {
    session: { accessToken: "extension-access-token", refreshToken: "extension-refresh-token", userId: ACCOUNT,
      isOnboarded: true, emailVerified: true, waitlistDeveloperBenefitStartedAt: null, waitlistDeveloperBenefitEndsAt: null },
    email: "user@example.test", context, keyContext,
  };
  return { opened, redeemed, member, masterKey, accountSecret: accountSecret.slice(), grantSecret: toBase64Url(grantSecret) };
}

function harness(redeem: (body: Record<string, unknown>) => Response) {
  const storage = new FakeStorageArea();
  const accountSecrets = new FakeAccountSecretDevice();
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ url, body });
    if (url.includes("/api/auth/extension-connect/grants/")) return redeem(body);
    return new Response(null, { status: url.endsWith("/api/auth/logout") ? 204 : 404 });
  });
  const manager = new SessionManager({ store: new SessionStore(storage), authClient: new AuthClient(fetch, API),
    autoLock: new AutoLock(new FakeAlarms(), () => {}), accountSecrets, now: () => 1_000_000 });
  return { manager, storage, accountSecrets, calls };
}

const logoutCalls = (calls: Array<{ url: string; body: Record<string, unknown> }>) => calls.filter(call => call.url.endsWith("/api/auth/logout"));

describe("extension connect session installation", () => {
  it("redeems, binds the member key and installs its own session, MasterKey and Secret Key", async () => {
    const t = await transfer();
    const h = harness(() => Response.json(t.redeemed));
    const installer = await h.manager.beginExtensionConnect(API, () => undefined);

    await expect(installer.complete(t.opened)).resolves.toEqual({ accountId: ACCOUNT, email: "user@example.test" });

    expect(h.calls[0]).toEqual({ url: `${API}/api/auth/extension-connect/grants/${vectorContext.grantId}/redeem`, body: { grantSecret: t.grantSecret } });
    expect(await h.manager.getStatus()).toBe("unlocked");
    const keys = h.manager.getKeys()!;
    expect(keys.privateKey.matches(t.member.handles[0]!)).toBe(true);
    expect(keys.masterKey.matches(t.masterKey)).toBe(true);
    expect(keys.memberKeyVersion).toBe(3);
    expect(await h.accountSecrets.load(SCOPE)).toEqual(t.accountSecret);
    expect(JSON.stringify(h.storage.values())).not.toContain("extension-refresh-token");
    expect(t.opened.accountSecret.every(byte => byte === 0)).toBe(true);
    expect(logoutCalls(h.calls)).toEqual([]);
  });

  it("revokes the redeemed session and keeps nothing when Identity's key context differs from the envelope", async () => {
    const t = await transfer();
    const h = harness(() => Response.json({ ...t.redeemed, keyContext: { ...t.redeemed.keyContext, memberKeyVersion: 4 } }));
    const installer = await h.manager.beginExtensionConnect(API, () => undefined);

    await expect(installer.complete(t.opened)).rejects.toMatchObject({ code: "binding" });

    expect(await h.manager.getStatus()).toBe("signed-out");
    expect(h.manager.getKeys()).toBeNull();
    expect(await h.accountSecrets.load(SCOPE)).toBeNull();
    expect(logoutCalls(h.calls)).toEqual([{ url: `${API}/api/auth/logout`, body: { refreshToken: "extension-refresh-token" } }]);
  });

  it("revokes the redeemed session when the route closes before installation", async () => {
    const t = await transfer();
    let routeOpen = true;
    const h = harness(() => { routeOpen = false; return Response.json(t.redeemed); });
    const installer = await h.manager.beginExtensionConnect(API, () => { if (!routeOpen) throw new Error("route closed"); });

    await expect(installer.complete(t.opened)).rejects.toThrow();

    expect(await h.manager.getStatus()).toBe("signed-out");
    expect(await h.accountSecrets.load(SCOPE)).toBeNull();
    expect(logoutCalls(h.calls)).toHaveLength(1);
  });

  it("does not redeem for an account whose Secret Key this browser already keeps", async () => {
    const t = await transfer();
    const h = harness(() => Response.json(t.redeemed));
    await h.accountSecrets.store(SCOPE, await randomBytes(32));
    const installer = await h.manager.beginExtensionConnect(API, () => undefined);

    await expect(installer.complete(t.opened)).rejects.toThrow();
    expect(h.calls).toEqual([]);
  });

  it("is cancelled by a session lifecycle change before redeeming", async () => {
    const t = await transfer();
    const h = harness(() => Response.json(t.redeemed));
    const installer = await h.manager.beginExtensionConnect(API, () => undefined);
    await h.manager.lock("manual");

    await expect(installer.complete(t.opened)).rejects.toThrow();
    expect(h.calls).toEqual([]);
  });

  it("leaves nothing behind when Identity refuses the grant", async () => {
    const t = await transfer();
    const h = harness(() => Response.json({ errors: { generalErrors: ["extension-connect-consumed"] } }, { status: 410 }));
    const installer = await h.manager.beginExtensionConnect(API, () => undefined);

    await expect(installer.complete(t.opened as ExtensionConnectOpened)).rejects.toThrow();
    expect(await h.manager.getStatus()).toBe("signed-out");
    expect(logoutCalls(h.calls)).toEqual([]);
  });
});
