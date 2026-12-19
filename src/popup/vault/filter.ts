/**
 * Local, case-insensitive search over the unlocked metadata: name, domain (the
 * rpId of a passkey) and account. Kept in the popup (not imported from the
 * background) so the popup bundle stays free of the PSL library.
 */

import type { EntryMetadata } from "../../background/vault/entry-metadata";

export function filterEntries(
  entries: readonly EntryMetadata[],
  query: string,
): EntryMetadata[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...entries];
  return entries.filter(
    (entry) =>
      entry.name.toLowerCase().includes(q) ||
      (entry.urlDomain?.toLowerCase().includes(q) ?? false) ||
      (entry.username?.toLowerCase().includes(q) ?? false) ||
      (entry.host?.toLowerCase().includes(q) ?? false),
  );
}
