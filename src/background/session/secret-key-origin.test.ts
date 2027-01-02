import { formatSecretKey, loadAccountSecretFromDevice, storeAccountSecretOnDevice } from "@palladin/crypto";
import { beforeEach, describe, expect, it } from "vitest";

import type { Connection } from "../../shared/config/connection";
import { CONNECTIONS_CONFIG_KEY, SERVER_CONFIG_KEY, ServerConfigStore } from "../config/server-config-store";
import { AuthClient } from "./auth-client";
import { AutoLock } from "./auto-lock";
import { browserAccountSecretDevice } from "./identity-profile";
import { SessionManager } from "./session-manager";
import { SessionStore } from "./session-store";
import { buildTestAccount, FakeAlarms, FakeStorageArea, mockBackend, secretKeyScope, type TestAccount } from "./test-support";

const SERVER_A = "https://a.test";
const SERVER_B = "https://b.test";

const connection = (apiUrl: string): Connection =>
  ({ name: apiUrl, apiUrl, webUrl: apiUrl, sharedUnlockEnabled: false, allowHttp: false });

/** One browser: the real device wrapper, one session store and the saved connections, packaged for server A. */
async function browser(account: TestAccount, { ...configured }: Record<string, unknown> = {}) {
  const config = new ServerConfigStore({
    get: async (key) => ({ [String(key)]: configured[String(key)] }),
    set: async (items) => { Object.assign(configured, items); },
    remove: async (key) => { delete configured[String(key)]; },
  }, SERVER_A);
  await config.initialize();
  // Both servers name the same account ID and salt in the anonymous login bootstrap.
  const backend = mockBackend(account);
  const requests: string[] = [];
  const authClient = new AuthClient(async (input, init) => {
    requests.push(String(input));
    return backend.fetch(input, init);
  }, () => config.apiUrl);
  let manager: SessionManager;
  const autoLock = new AutoLock(new FakeAlarms(), () => void manager.lock());
  manager = new SessionManager({ store: new SessionStore(new FakeStorageArea()), authClient, autoLock, now: () => 1_000_000,
    unboundSecretOrigin: () => config.unboundSecretOrigin });
  return {
    manager, requests,
    connect: async (apiUrl: string) => { await manager.logout(); await config.saveConnection(connection(apiUrl)); },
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
    const b = await browser(account);
    await expect(b.enroll()).resolves.toEqual({ status: "unlocked" });
    await b.connect(SERVER_B);

    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });

    expect(b.requests.filter(url => url.startsWith(SERVER_B))).toEqual([`${SERVER_B}/api/auth/login/salt`]);
  });

  it("still signs in to the enrolling server with only the password", async () => {
    const b = await browser(account);
    await b.enroll();
    await b.connect(SERVER_B);
    await b.login();
    await b.connect(SERVER_A);

    await expect(b.login()).resolves.toEqual({ status: "unlocked" });
  });

  it("signs in with an older Secret Key and only the password while one server was ever configured", async () => {
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);
    const b = await browser(account);

    await expect(b.login()).resolves.toEqual({ status: "unlocked" });

    expect(await loadAccountSecretFromDevice(account.accountId)).toBeNull();
    await b.manager.logout();
    await expect(b.login()).resolves.toEqual({ status: "unlocked" });
  });

  it("keeps an older Secret Key for its server when another one is added before the next sign-in", async () => {
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);
    const b = await browser(account);
    await b.connect(SERVER_B);

    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });
    expect(b.requests).toEqual([`${SERVER_B}/api/auth/login/salt`]);

    await b.connect(SERVER_A);
    await expect(b.login()).resolves.toEqual({ status: "unlocked" });
  });

  it.each(["enrolling", "removing"] as const)("keeps the older Secret Key of one server when %s the same account on another", async (action) => {
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);
    const b = await browser(account);
    await b.connect(SERVER_B);
    await expect(b.enroll()).resolves.toEqual({ status: "unlocked" });
    if (action === "removing") await b.manager.removeAccountFromBrowser();

    await b.connect(SERVER_A);
    await expect(b.login()).resolves.toEqual({ status: "unlocked" });
  });

  it.each([
    ["a saved connection", { [CONNECTIONS_CONFIG_KEY]: { connections: [connection(SERVER_B)], activeApiUrl: SERVER_B } }, SERVER_B],
    ["a saved server address", { [SERVER_CONFIG_KEY]: SERVER_B }, SERVER_B],
    ["a return to the packaged server", { [SERVER_CONFIG_KEY]: SERVER_A }, SERVER_A],
  ])("sends nothing with an older Secret Key whose server is uncertain after %s", async (_name, configured, active) => {
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);
    const b = await browser(account, configured);

    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });

    expect(b.requests).toEqual([`${active}/api/auth/login/salt`]);
  });

  it("binds an older Secret Key to the server of the sealed session it unlocks", async () => {
    const b = await browser(account, { [SERVER_CONFIG_KEY]: SERVER_A });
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
    const b = await browser(account);
    await b.enroll();
    await storeAccountSecretOnDevice(account.accountId, account.accountSecret);

    await b.manager.removeAccountFromBrowser();

    expect(await loadAccountSecretFromDevice(account.accountId)).toBeNull();
    await expect(b.login()).resolves.toEqual({ status: "secret-key-required" });
  });
});
