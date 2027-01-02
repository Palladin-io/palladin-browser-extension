import { siteHostOf } from '@shared/security/login-address';
import { capturePreferences } from '../capture/preferences-runtime';
import { serverConfig } from '../config/server-runtime';
import { sessionManager } from '../session/runtime';
import { entryUsage, unlockedAccount, type UnlockedAccount } from '../vault/inline-recency-runtime';
import { protocol2Client, vaultData } from '../vault/runtime';
import { LoginAddressCatalog } from './login-address-catalog';
import { LoginAddressReports } from './login-address-reports';
import { LoginAddresses } from './login-addresses';

const storage = {
  get: (keys: string[]) => chrome.storage.local.get(keys),
  set: (values: Record<string, unknown>) => chrome.storage.local.set(values),
};
const now = () => Date.now();
const random = () => crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32;

let account: UnlockedAccount | null = null;
const current = (): UnlockedAccount => {
  if (account === null) throw new Error('Session ended');
  return account;
};

const catalog = new LoginAddressCatalog(storage, () => serverConfig.apiUrl,
  (etag) => current().request((token, signal) => protocol2Client.getLoginAddressCatalog(token, etag, signal)), now);
const reports = new LoginAddressReports(storage, now, random, capturePreferences);
export const loginAddresses = new LoginAddresses({ usage: entryUsage, catalog, reports, now });

sessionManager.hooks.onUnlocked(({ userId }) => {
  account = unlockedAccount(userId);
  if (account) reports.open(account);
});
sessionManager.hooks.onLocked(() => {
  account = null;
  reports.close();
  loginAddresses.clear();
});

/** Runs on unlock and with the periodic sync. Downloads at most daily and sends at most one due report. */
export async function syncLoginAddresses(): Promise<void> {
  if (account === null) return;
  await catalog.refresh().catch(() => undefined);
  if (account === null || !catalog.available) return;
  const { request } = account;
  await reports.sendDue((report) => loginAddresses.reportNeeded(report),
    (report) => request((token, signal) => protocol2Client.reportLoginAddress(token, report, signal)));
}

export const forgetLoginAddressReports = (profileId: string): Promise<void> => reports.forget(profileId);

/** The user's submitted login equals this saved Entry. */
export async function recognizeLoginAccount(tabId: number, url: string, vaultId: string, entryId: string): Promise<void> {
  const before = account;
  const entry = (await vaultData.getMetadata()).find((item) => item.vaultId === vaultId && item.id === entryId);
  const siteHost = siteHostOf(entry?.urlDomain);
  if (before !== null && account === before && siteHost !== null && entry?.username !== undefined)
    loginAddresses.accountRecognized(tabId, url, { siteHost, username: entry.username });
}
