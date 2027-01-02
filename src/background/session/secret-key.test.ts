import { memberPublicKey } from '../../test/key-handles';
import {
  computePairingSas,
  formatSecretKey,
  fromBase64Url,
  generateAccountSecret,
  generatePairingKeyPair,
  IDENTITY_KDF_PROFILE,
  parsePairingQr,
  sealAccountSecretForPairing,
  toBase64Url,
  type PairingEnvelope,
} from "@palladin/crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { AuthClient, type FetchLike } from "./auth-client";
import { AutoLock } from "./auto-lock";
import { SecretKeyEnrollment, type SecretKeyScope } from "./secret-key-enrollment";
import { SessionManager } from "./session-manager";
import { SessionStore } from "./session-store";
import {
  buildTestAccount,
  FakeAccountSecretDevice,
  FakeAlarms,
  FakeStorageArea,
  mockBackend,
  secretKeyScope,
  type MockBackendOptions,
  type TestAccount,
} from "./test-support";
import { MasterPasswordUnlock } from "./unlock-source";

const API = "https://api.test";
const TRANSFER_ID = "07070707-0707-4707-8707-070707070707";
const PAIRING_TRANSFER_ID = toBase64Url(Uint8Array.from([7, 7, 7, 7, 7, 7, 0x47, 7, 0x87, 7, 7, 7, 7, 7, 7, 7]));
const CHALLENGE = toBase64Url(new Uint8Array(32).fill(9));
const POLL_TOKEN = "poll-token";
const OTHER_ACCOUNT_ID = "99887766-5544-4332-8110-ffeeddccbbaa";

interface TransferBackend {
  recipientPublicKey: Uint8Array | null;
  envelope: PairingEnvelope | "consumed" | null;
  claimStatus: number | null;
  cancelled: string[];
}

function harness(account: TestAccount, device = new FakeAccountSecretDevice(), transfer: TransferBackend = {
  recipientPublicKey: null, envelope: null, claimStatus: null, cancelled: [],
}, options: MockBackendOptions = {}, storage = new FakeStorageArea(), transferId = TRANSFER_ID) {
  const backend = mockBackend(account, options);
  const loginBodies: Record<string, unknown>[] = [];
  const doFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (url === `${API}/api/auth/secret-key-transfers`) {
      transfer.recipientPublicKey = fromBase64Url(String(body["recipientPublicKey"]), 1216);
      return Response.json({ transferId, challenge: CHALLENGE, pollToken: POLL_TOKEN,
        expiresAt: new Date(1_000_000 + 300_000).toISOString() });
    }
    if (url === `${API}/api/auth/secret-key-transfers/${TRANSFER_ID}/claim`) {
      if (body["pollToken"] !== POLL_TOKEN) return new Response(null, { status: 404 });
      if (transfer.claimStatus) return new Response(null, { status: transfer.claimStatus });
      if (!transfer.envelope) return new Response(null, { status: 202 });
      if (transfer.envelope === "consumed") return new Response(null, { status: 410 });
      const envelope = transfer.envelope;
      transfer.envelope = "consumed";
      return Response.json({ accountId: account.accountId, ...envelope });
    }
    if (url === `${API}/api/auth/secret-key-transfers/${TRANSFER_ID}` && init?.method === "DELETE") {
      transfer.cancelled.push(String(body["pollToken"]));
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/api/auth/login")) loginBodies.push(body);
    return backend.fetch(input, init);
  };
  const now = { value: 1_000_000 };
  let mgr: SessionManager;
  const autoLock = new AutoLock(new FakeAlarms(), () => void mgr.lock());
  mgr = new SessionManager({
    store: new SessionStore(storage),
    authClient: new AuthClient(doFetch, API),
    autoLock,
    now: () => now.value,
    accountSecrets: device,
  });
  return { mgr, device, transfer, loginBodies, now };
}

/** The signed-in sender device: scans the QR, confirms the SAS and seals. */
async function approveFromSender(
  qrPayload: string,
  relayedKey: Uint8Array,
  accountId: string,
  accountSecret: Uint8Array,
): Promise<{ envelope: PairingEnvelope; sas: string }> {
  const qr = parsePairingQr(qrPayload);
  if (qr.flow !== "recipient-shows-qr") throw new Error("unexpected flow");
  const session = { accountId, transferId: qr.transferId, challenge: CHALLENGE, recipientPublicKey: relayedKey };
  const envelope = await sealAccountSecretForPairing({
    ...session, flow: "recipient-shows-qr", scannedRecipientPublicKeyDigest: qr.recipientPublicKeyDigest, sasConfirmed: true,
  }, accountSecret);
  return { envelope, sas: computePairingSas(session) };
}

describe("Identity v2 sign-in with the Secret Key", () => {
  let secret: Uint8Array;
  let account: TestAccount;

  beforeAll(async () => {
    secret = await generateAccountSecret();
    account = await buildTestAccount(undefined, undefined, secret);
  });

  it("signs in with the Secret Key held by this browser", async () => {
    const device = new FakeAccountSecretDevice();
    await device.store(secretKeyScope(account), secret);
    const { mgr, loginBodies } = harness(account, device);

    await expect(mgr.login(account.email, account.password)).resolves.toEqual({ status: "unlocked" });
    expect(loginBodies[0]).toMatchObject({ securityVersion: 2, kdfProfileId: "identity-argon2id-account-secret-v2" });
    expect(await memberPublicKey(mgr.getKeys()!.privateKey)).toBe(account.memberPublicKey);
  });

  it("asks for the Secret Key before deriving or sending anything", async () => {
    const { mgr, loginBodies } = harness(account);

    await expect(mgr.login(account.email, account.password)).resolves.toEqual({ status: "secret-key-required" });
    expect(loginBodies).toHaveLength(0);
    expect(await mgr.getStatus()).toBe("signed-out");
  });

  it("keeps a typed Secret Key only after the login proves it", async () => {
    const { mgr, device } = harness(account);
    await mgr.login(account.email, account.password);

    mgr.secretKey.submitSecretKey(formatSecretKey(account.accountId, secret));
    await expect(mgr.login(account.email, "wrong password")).rejects.toMatchObject({ code: "invalid-credentials" });
    expect(device.secrets.size).toBe(0);

    await expect(mgr.login(account.email, account.password)).resolves.toEqual({ status: "unlocked" });
    expect(await device.load(secretKeyScope(account))).toEqual(secret);
  });

  it("rejects a Secret Key that belongs to another account", async () => {
    const { mgr } = harness(account);
    await mgr.login(account.email, account.password);

    expect(() => mgr.secretKey.submitSecretKey(formatSecretKey(OTHER_ACCOUNT_ID, secret)))
      .toThrow(expect.objectContaining({ code: "secret-key-invalid" }));
  });

  it("fails closed for a password-only account before deriving or sending anything", async () => {
    const passwordOnly = { ...account, profile: { id: IDENTITY_KDF_PROFILE.id, securityVersion: IDENTITY_KDF_PROFILE.securityVersion } };
    const device = new FakeAccountSecretDevice();
    await device.store(secretKeyScope(account), secret);
    const { mgr, loginBodies } = harness(passwordOnly, device);

    await expect(mgr.login(account.email, account.password)).rejects.toMatchObject({ code: "upgrade-required" });
    expect(loginBodies).toHaveLength(0);
    expect(await mgr.getStatus()).toBe("signed-out");
  });

  it("unlocks offline with the device Secret Key and fails closed without it", async () => {
    const device = new FakeAccountSecretDevice();
    await device.store(secretKeyScope(account), secret);
    const { mgr } = harness(account, device);
    await mgr.login(account.email, account.password);
    await mgr.lock();

    await mgr.unlock(new MasterPasswordUnlock(account.password, device));
    expect(await mgr.getStatus()).toBe("unlocked");

    await mgr.lock();
    await device.delete(secretKeyScope(account));
    await expect(mgr.unlock(new MasterPasswordUnlock(account.password, device)))
      .rejects.toMatchObject({ code: "secret-key-required" });
    expect(await mgr.getStatus()).toBe("locked");
  });

  it("binds the member key to the authenticated account key version across a worker restart", async () => {
    const device = new FakeAccountSecretDevice();
    await device.store(secretKeyScope(account), secret);
    const storage = new FakeStorageArea();
    const first = harness(account, device, undefined, { memberKeyVersion: 7 }, storage);
    await first.mgr.login(account.email, account.password);
    expect(first.mgr.getKeys()).toMatchObject({ memberKeyVersion: 7 });

    const restarted = harness(account, device, undefined, { memberKeyVersion: 99 }, storage);
    await restarted.mgr.unlock(new MasterPasswordUnlock(account.password, device));

    expect(restarted.mgr.getKeys()).toMatchObject({ memberKeyVersion: 7 });
  });

  it("refuses to sign in when the account names no member key version", async () => {
    const device = new FakeAccountSecretDevice();
    await device.store(secretKeyScope(account), secret);
    const { mgr } = harness(account, device, undefined, { memberKeyVersion: null });

    await expect(mgr.login(account.email, account.password)).rejects.toMatchObject({ code: "no-account-material" });
    expect(mgr.getKeys()).toBeNull();
  });

  it("keeps the Secret Key on sign-out, so signing in again needs only the password", async () => {
    const device = new FakeAccountSecretDevice();
    await device.store(secretKeyScope(account), secret);
    const { mgr } = harness(account, device);
    await mgr.login(account.email, account.password);

    await mgr.logout("manual");
    expect(await device.load(secretKeyScope(account))).toEqual(secret);

    await expect(mgr.login(account.email, account.password)).resolves.toMatchObject({ status: "unlocked" });
    await mgr.logout();
    expect(await device.load(secretKeyScope(account))).toEqual(secret);
  });

  it("removing the account from this browser forgets the Secret Key and signs out", async () => {
    const device = new FakeAccountSecretDevice();
    await device.store(secretKeyScope(account), secret);
    const { mgr } = harness(account, device);
    await mgr.login(account.email, account.password);

    await mgr.removeAccountFromBrowser();

    expect(device.secrets.size).toBe(0);
    expect(mgr.getKeys()).toBeNull();
    expect(await mgr.getStatus()).toBe("signed-out");
  });

  it("reports a failed Secret Key deletion instead of a completed account removal", async () => {
    class FailingDelete extends FakeAccountSecretDevice {
      override async delete(): Promise<void> {
        throw new Error("storage unavailable");
      }
    }
    const device = new FailingDelete();
    await device.store(secretKeyScope(account), secret);
    const { mgr } = harness(account, device);
    await mgr.login(account.email, account.password);

    await expect(mgr.removeAccountFromBrowser()).rejects.toThrow("storage unavailable");
    expect(mgr.getKeys()).toBeNull();
    expect(await mgr.getStatus()).toBe("signed-out");
  });

  for (const [ending, kept] of [["sign-out", true], ["account removal", false]] as const) {
    it(`${kept ? "keeps" : "forgets"} a proven Secret Key whose write was still pending when ${ending} ran`, async () => {
      let storeStarted!: () => void;
      let releaseStore!: () => void;
      const started = new Promise<void>((resolve) => { storeStarted = resolve; });
      const released = new Promise<void>((resolve) => { releaseStore = resolve; });
      class SlowDevice extends FakeAccountSecretDevice {
        override async store(scope: SecretKeyScope, accountSecret: Uint8Array): Promise<void> {
          storeStarted();
          await released;
          await super.store(scope, accountSecret);
        }
      }
      const device = new SlowDevice();
      const { mgr } = harness(account, device);
      await mgr.login(account.email, account.password);
      mgr.secretKey.submitSecretKey(formatSecretKey(account.accountId, secret));

      const login = mgr.login(account.email, account.password);
      await started;
      await (kept ? mgr.logout("manual") : mgr.removeAccountFromBrowser());
      releaseStore();

      await expect(login).rejects.toBeDefined();
      expect(device.secrets.size).toBe(kept ? 1 : 0);
      expect(await mgr.getStatus()).toBe("signed-out");
    });
  }

  it("wipes a Secret Key whose load was still pending when sign-out ran", async () => {
    let loadStarted!: () => void;
    let releaseLoad!: () => void;
    const started = new Promise<void>((resolve) => { loadStarted = resolve; });
    const released = new Promise<void>((resolve) => { releaseLoad = resolve; });
    const loaded: Uint8Array[] = [];
    class SlowDevice extends FakeAccountSecretDevice {
      override async load(scope: SecretKeyScope): Promise<Uint8Array | null> {
        loadStarted();
        await released;
        const value = await super.load(scope);
        if (value) loaded.push(value);
        return value;
      }
    }
    const device = new SlowDevice();
    await device.store(secretKeyScope(account), secret);
    const { mgr, loginBodies } = harness(account, device);

    const login = mgr.login(account.email, account.password);
    await started;
    await mgr.logout("manual");
    releaseLoad();

    await expect(login).rejects.toBeDefined();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual(new Uint8Array(loaded[0]!.length));
    expect(loginBodies).toHaveLength(0);
  });
});

describe("Secret Key transfer to this browser (recipient-shows-qr)", () => {
  let secret: Uint8Array;
  let account: TestAccount;

  beforeAll(async () => {
    secret = await generateAccountSecret();
    account = await buildTestAccount(undefined, undefined, secret);
  });

  it("shows the same SAS as the sender, claims the envelope and finishes sign-in", async () => {
    const { mgr, device, transfer } = harness(account);
    await mgr.login(account.email, account.password);

    const offer = await mgr.secretKey.startTransfer();
    expect(offer.expiresAt).toBeLessThanOrEqual(1_000_000 + 300_000);
    await expect(mgr.secretKey.pollTransfer()).resolves.toBe("pending");

    expect(parsePairingQr(offer.qrPayload)).toMatchObject({ transferId: PAIRING_TRANSFER_ID });
    const approved = await approveFromSender(offer.qrPayload, transfer.recipientPublicKey!, account.accountId, secret);
    expect(approved.sas).toBe(offer.sas);
    transfer.envelope = approved.envelope;
    await expect(mgr.secretKey.pollTransfer()).resolves.toBe("ready");

    await expect(mgr.login(account.email, account.password)).resolves.toEqual({ status: "unlocked" });
    expect(await device.load(secretKeyScope(account))).toEqual(secret);
  });

  it("shows a different SAS when the relay substitutes the recipient key", async () => {
    const { mgr } = harness(account);
    await mgr.login(account.email, account.password);
    const offer = await mgr.secretKey.startTransfer();
    const relayed = (await generatePairingKeyPair()).publicKey;

    expect(computePairingSas({ accountId: account.accountId, transferId: PAIRING_TRANSFER_ID, challenge: CHALLENGE,
      recipientPublicKey: relayed })).not.toBe(offer.sas);
    await expect(approveFromSender(offer.qrPayload, relayed, account.accountId, secret))
      .rejects.toMatchObject({ code: "recipient-key-digest-mismatch" });
  });

  it("rejects an envelope sealed for another account without keeping anything", async () => {
    const { mgr, transfer } = harness(account);
    await mgr.login(account.email, account.password);
    const offer = await mgr.secretKey.startTransfer();
    transfer.envelope = (await approveFromSender(offer.qrPayload, transfer.recipientPublicKey!, OTHER_ACCOUNT_ID, secret)).envelope;

    await expect(mgr.secretKey.pollTransfer()).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
    await expect(mgr.login(account.email, account.password)).resolves.toEqual({ status: "secret-key-required" });
  });

  it("rejects a malformed envelope", async () => {
    const { mgr, transfer } = harness(account);
    await mgr.login(account.email, account.password);
    await mgr.secretKey.startTransfer();
    transfer.envelope = { kemCiphertext: toBase64Url(new Uint8Array(1120)), ciphertext: "short" };

    await expect(mgr.secretKey.pollTransfer()).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
  });

  it("rejects a sealed claim without its ciphertext", async () => {
    const { mgr, transfer } = harness(account);
    await mgr.login(account.email, account.password);
    const offer = await mgr.secretKey.startTransfer();
    const { envelope } = await approveFromSender(offer.qrPayload, transfer.recipientPublicKey!, account.accountId, secret);
    transfer.envelope = { kemCiphertext: envelope.kemCiphertext } as PairingEnvelope;

    await expect(mgr.secretKey.pollTransfer()).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
    await expect(mgr.login(account.email, account.password)).resolves.toEqual({ status: "secret-key-required" });
  });

  it("ends an expired or consumed session", async () => {
    const { mgr, transfer, now } = harness(account);
    await mgr.login(account.email, account.password);
    await mgr.secretKey.startTransfer();
    transfer.claimStatus = 410;
    await expect(mgr.secretKey.pollTransfer()).rejects.toMatchObject({ code: "secret-key-transfer-failed" });

    transfer.claimStatus = null;
    await mgr.secretKey.startTransfer();
    now.value += 300_000;
    await expect(mgr.secretKey.pollTransfer()).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
    expect(transfer.cancelled).toContain(POLL_TOKEN);
  });

  it("ends the transfer when the backend relays a non-canonical transfer id", async () => {
    const { mgr } = harness(account, undefined, undefined, {}, undefined, "07070707-0707-4707-8707-07070707070");

    await mgr.login(account.email, account.password);
    await expect(mgr.secretKey.startTransfer()).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
  });

  it("cannot start a transfer before a sign-in named the account", async () => {
    const { mgr } = harness(account);

    await expect(mgr.secretKey.startTransfer()).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
  });
});

describe("Overlapping Secret Key transfer starts", () => {
  it("keeps only the newest transfer and cancels a superseded one", async () => {
    const olderId = "01010101-0101-4101-8101-010101010101";
    const newerId = "02020202-0202-4202-8202-020202020202";
    const created: ((transferId: string) => void)[] = [];
    const claimed: string[] = [];
    const cancelled: string[] = [];
    const doFetch: FetchLike = async (input, init) => {
      const url = String(input);
      if (url === `${API}/api/auth/secret-key-transfers`) {
        const transferId = await new Promise<string>((respond) => { created.push(respond); });
        return Response.json({ transferId, challenge: CHALLENGE, pollToken: `poll-${transferId}`,
          expiresAt: new Date(1_000_000 + 300_000).toISOString() });
      }
      if (url.endsWith("/claim")) {
        claimed.push(url);
        return new Response(null, { status: 202 });
      }
      if (init?.method === "DELETE") {
        cancelled.push(url);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    };
    const enrollment = new SecretKeyEnrollment(new AuthClient(doFetch, API), () => 1_000_000);
    enrollment.require({ accountId: OTHER_ACCOUNT_ID, apiUrl: API });

    const older = enrollment.startTransfer();
    await vi.waitFor(() => expect(created).toHaveLength(1));
    const newer = enrollment.startTransfer();
    await vi.waitFor(() => expect(created).toHaveLength(2));
    created[1]!(newerId);
    const offer = await newer;
    created[0]!(olderId);

    await expect(older).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
    expect(cancelled).toEqual([`${API}/api/auth/secret-key-transfers/${olderId}`]);
    await expect(enrollment.pollTransfer()).resolves.toBe("pending");
    expect(claimed).toEqual([`${API}/api/auth/secret-key-transfers/${newerId}/claim`]);
    expect(parsePairingQr(offer.qrPayload)).toMatchObject({ flow: "recipient-shows-qr" });
  });
});
