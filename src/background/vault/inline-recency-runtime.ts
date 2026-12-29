import { openEntryUsage, sealEntryUsage } from "@palladin/crypto";

import { serverConfig } from "../config/server-runtime";
import { sessionManager } from "../session/runtime";
import { matchesTab } from "./domain";
import { EntryUsage, type EntryRef, type EntryUsageSession } from "./entry-usage";
import { InMemoryInlineAutofillRecency } from "./inline-runtime";
import { protocol2Client, vaultData } from "./runtime";
import { VaultClientError } from "./transport";

type Request = <T>(operation: (token: string, signal: AbortSignal) => Promise<T>) => Promise<T>;
export interface UnlockedAccount extends EntryUsageSession { readonly request: Request }

const REQUEST_TIMEOUT_MS = 15_000;

export const entryUsage = new EntryUsage({
  get: (keys) => chrome.storage.local.get(keys),
  set: (values) => chrome.storage.local.set(values),
});
export const inlineAutofillRecency = new InMemoryInlineAutofillRecency(entryUsage);

const profileId = (userId: string): string => `${serverConfig.apiUrl}:${userId}`;

/** Seals for, and calls the API as, the account unlocked now; throws once that session has ended. */
export function unlockedAccount(userId: string): UnlockedAccount | null {
  const keys = sessionManager.getKeys(), { apiUrl } = serverConfig;
  if (!keys) return null;
  const context = { accountId: userId, memberKeyVersion: keys.memberKeyVersion };
  const assertCurrent = () => {
    if (sessionManager.getKeys() !== keys || serverConfig.apiUrl !== apiUrl) throw new Error("Session ended");
  };
  const request: Request = async (operation) => {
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
    request,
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
  const session = unlockedAccount(userId);
  if (session) entryUsage.open(session);
});
sessionManager.hooks.onLocked(() => inlineAutofillRecency.clear());

/** Runs on unlock and with the periodic sync, never per sign-in: its timing is visible to the server. */
export const syncEntryUsage = (): Promise<void> => entryUsage.sync();

/** Run `remove` and drop the removed account's usage order and login address reports from this browser. */
export async function forgetUsageAfter<T>(remove: () => Promise<T>, forgetReports: (profileId: string) => Promise<void>): Promise<T> {
  const userId = await sessionManager.getUserId();
  const profile = userId === null ? null : profileId(userId);
  try { return await remove(); }
  finally { if (profile !== null) await Promise.allSettled([entryUsage.forget(profile), forgetReports(profile)]); }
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
