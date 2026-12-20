import { serverConfig } from "../config/server-runtime";
import { sessionManager } from "../session/runtime";
import { EntryUsage } from "./entry-usage";
import { InMemoryInlineAutofillRecency } from "./inline-runtime";
import { vaultData } from "./runtime";

const usage = new EntryUsage({
  get: (keys) => chrome.storage.local.get(keys),
  set: (values) => chrome.storage.local.set(values),
});
export const inlineAutofillRecency = new InMemoryInlineAutofillRecency(usage);

const profileId = (userId: string): string => `${serverConfig.apiUrl}:${userId}`;
sessionManager.hooks.onUnlocked(({ userId }) => usage.open(profileId(userId)));
sessionManager.hooks.onLocked(() => inlineAutofillRecency.clear());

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
  const metadata = await vaultData.getMetadata();
  if (keys === null || sessionManager.getKeys() !== keys) return;
  const username = (ref: { vaultId: string; entryId: string } | null) =>
    metadata.find((entry) => entry.vaultId === ref?.vaultId && entry.id === ref.entryId)?.username;
  // The same account saved twice: keep the copy the user filled, not the first identical one found.
  if (filled !== null && username(filled) !== undefined && username(filled) === username({ vaultId, entryId })) return;
  inlineAutofillRecency.remember(vaultId, entryId);
}
