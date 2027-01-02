import { formatSecretKey, loadAccountSecretFromDevice, storeAccountSecretOnDevice } from "@palladin/crypto";
import { beforeEach, describe, expect, it } from "vitest";

import { AuthClient } from "./auth-client";
import { AutoLock } from "./auto-lock";
import { browserAccountSecretDevice } from "./identity-profile";
import { SessionManager } from "./session-manager";
import { SessionStore } from "./session-store";
import { buildTestAccount, FakeAlarms, FakeStorageArea, mockBackend, secretKeyScope, type TestAccount } from "./test-support";

const SERVER_A = "https://a.test";
const SERVER_B = "https://b.test";

/** One browser: the real device wrapper and one session store, with a switchable active server. */
function browser(account: TestAccount) {
  const connection = { apiUrl: SERVER_A };
  // Both servers name the same account ID and salt in the anonymous login bootstrap.
  const backend = mockBackend(account);
  const requests: string[] = [];
  const authClient = new AuthClient(async (input, init) => {
    requests.push(String(input));
    return backend.fetch(input, init);
  }, () => connection.apiUrl);
  let manager: SessionManager;
  const autoLock = new AutoLock(new FakeAlarms(), () => void manager.lock());
  manager = new SessionManager({ store: new SessionStore(new FakeStorageArea()), authClient, autoLock, now: () => 1_000_000 });
  return {
    manager, requests,
    connect: async (apiUrl: string) => { await manager.logout(); connection.apiUrl = apiUrl; },
    login: () => manager.login(account.email, account.password),
    enroll: async () => {
      await manager.login(account.email, account.password);
      manager.secretKey.submitSecretKey(formatSecretKey(account.accountId, account.accountSecret));
      return manager.login(account.email, account.password);
    },
  };
}

describe("Secret Key kept for the server it was enrolled for", () => {
  let account: TestAccount;

  beforeEach(async () => {
    account = await buildTestAccount();
    for (const apiUrl of [SERVER_A, SERVER_B]) await browserAccountSecretDevice.delete(secretKeyScope(account, apiUrl));
  });

  it("sends no credential to another server that names the same account", async () => {
    const b = browser(account);
    await expect(b.enroll()).resolves.toEqual({ status: "unlocked" });
    await b.connect(SERVER_B);

    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });

    expect(b.requests.filter(url => url.startsWith(SERVER_B))).toEqual([`${SERVER_B}/api/auth/login/salt`]);
  });

  it("still signs in to the enrolling server with only the password", async () => {
    const b = browser(account);
    await b.enroll();
    await b.connect(SERVER_B);
    await b.login();
    await b.connect(SERVER_A);

    await expect(b.login()).resolves.toEqual({ status: "unlocked" });
  });

  it("sends nothing with a Secret Key kept before the server was recorded", async () => {
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);
    const b = browser(account);

    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });

    expect(b.requests).toEqual([`${SERVER_A}/api/auth/login/salt`]);
  });

  it("binds an older Secret Key to the server of the sealed session it unlocks", async () => {
    const b = browser(account);
    await b.enroll();
    await b.manager.lock();
    // The state left by an older version: a sealed session and a record naming only the account.
    await browserAccountSecretDevice.delete(secretKeyScope(account, SERVER_A));
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);

    await expect(b.manager.unlockWithPassword("wrong password")).rejects.toMatchObject({ code: "incorrect-password" });
    expect(await loadAccountSecretFromDevice(account.accountId)).toEqual(account.accountSecret);

    await b.manager.unlockWithPassword(account.password);
    expect(await loadAccountSecretFromDevice(account.accountId)).toBeNull();

    await b.connect(SERVER_B);
    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });
    await b.connect(SERVER_A);
    await expect(b.login()).resolves.toEqual({ status: "unlocked" });
  });

  it("forgets both the bound and the older record when the account is removed", async () => {
    const b = browser(account);
    await b.enroll();
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);

    await b.manager.removeAccountFromBrowser();

    expect(await loadAccountSecretFromDevice(account.accountId)).toBeNull();
    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });
  });
});
