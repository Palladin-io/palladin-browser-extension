import { openEntryUsage, sealEntryUsage } from "@palladin/crypto";

import { serverConfig } from "../config/server-runtime";
import { sessionManager } from "../session/runtime";
import { matchesTab } from "./domain";
import { EntryUsage, type EntryRef, type EntryUsageSession } from "./entry-usage";
import { InMemoryInlineAutofillRecency } from "./inline-runtime";
import { protocol2Client, vaultData } from "./runtime";
import { VaultClientError } from "./transport";

const REQUEST_TIMEOUT_MS = 15_000;

const usage = new EntryUsage({
  get: (keys) => chrome.storage.local.get(keys),
  set: (values) => chrome.storage.local.set(values),
});
export const inlineAutofillRecency = new InMemoryInlineAutofillRecency(usage);

const profileId = (userId: string): string => `${serverConfig.apiUrl}:${userId}`;

function unlockedSession(userId: string): EntryUsageSession | null {
  const keys = sessionManager.getKeys(), { apiUrl } = serverConfig;
  if (!keys) return null;
  const context = { accountId: userId, memberKeyVersion: keys.memberKeyVersion };
  const assertCurrent = () => {
    if (sessionManager.getKeys() !== keys || serverConfig.apiUrl !== apiUrl) throw new Error("Session ended");
  };
  const request = async <T>(operation: (token: string, signal: AbortSignal) => Promise<T>): Promise<T> => {
    const attempt = async (token: string | null) => {
      assertCurrent();
      if (token === null) throw new Error("Session ended");
      return operation(token, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    };
    try { return await attempt(await sessionManager.getAccessToken()); }
    catch (error) {
      if (!(error instanceof VaultClientError) || error.code !== "unauthorized") throw error;
      return attempt(await sessionManager.refreshAccessToken());
    }
  };
  return {
    profileId: profileId(userId),
    memberKeyVersion: keys.memberKeyVersion,
    seal: (plaintext) => { assertCurrent(); return sealEntryUsage(plaintext, keys.privateKey, context); },
    open: (payload) => { assertCurrent(); return openEntryUsage(payload, keys.privateKey, context); },
    pull: () => request((token, signal) => protocol2Client.getEntryUsage(token, signal)),
    push: (expectedRevision, payload) => request((token, signal) =>
      protocol2Client.putEntryUsage(token, { expectedRevision, memberKeyVersion: keys.memberKeyVersion, payload }, signal)),
  };
}

sessionManager.hooks.onUnlocked(({ userId }) => {
  const session = unlockedSession(userId);
  if (session) usage.open(session);
});
sessionManager.hooks.onLocked(() => inlineAutofillRecency.clear());

/** Runs on unlock and with the periodic sync, never per sign-in: its timing is visible to the server. */
export const syncEntryUsage = (): Promise<void> => usage.sync();

/** Run `remove` and drop the removed account's usage order from this browser. */
export async function forgetUsageAfter<T>(remove: () => Promise<T>): Promise<T> {
  const userId = await sessionManager.getUserId();
  const profile = userId === null ? null : profileId(userId);
  try { return await remove(); }
  finally { if (profile !== null) await usage.forget(profile).catch(() => undefined); }
}

/** Record a login the user submitted, also when Palladin did not fill it. */
export async function rememberSubmittedLogin(tabId: number, url: string, vaultId: string, entryId: string): Promise<void> {
  const keys = sessionManager.getKeys();
  const filled = inlineAutofillRecency.preferredForTab(tabId, url);
  // The same login saved twice: keep the copy the user filled, not the first identical one found.
  const keepFilled = filled !== null && await sameLogin(filled, { vaultId, entryId }).catch(() => false);
  if (keys === null || sessionManager.getKeys() !== keys) return;
  const used = keepFilled ? filled : { vaultId, entryId };
  inlineAutofillRecency.remember(used.vaultId, used.entryId);
  if (keepFilled) return;
  // The tab must not return to the account it filled before. A related host still needs an explicit choice.
  const entry = (await vaultData.getMetadata()).find((item) => item.vaultId === vaultId && item.id === entryId);
  if (entry && sessionManager.getKeys() === keys && matchesTab(url, entry.urlDomain)) {
    inlineAutofillRecency.rememberForTab(tabId, url, vaultId, entryId);
  }
}

async function sameLogin(left: EntryRef, right: EntryRef): Promise<boolean> {
  if (left.vaultId === right.vaultId && left.entryId === right.entryId) return true;
  const metadata = await vaultData.getMetadata();
  const username = (ref: EntryRef) => metadata.find((entry) => entry.vaultId === ref.vaultId && entry.id === ref.entryId)?.username;
  // Equal usernames are not enough: the filled copy may hold an outdated password.
  if (username(left) === undefined || username(left) !== username(right)) return false;
  const [first, second] = await Promise.all([left, right].map((ref) => vaultData.revealEntry(ref.vaultId, ref.entryId)));
  return first?.entryType === "credential" && second?.entryType === "credential"
    && first.content.username === second.content.username && first.content.password === second.content.password;
}
