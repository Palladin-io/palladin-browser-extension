/**
 * Entry type codes, redeclared locally for the popup so it can switch on the
 * kind (which copy/fill affordances to show) without importing the background
 * metadata module — that module pulls in the PSL library, which the popup does
 * not need. Values mirror the backend `EntryType` enum.
 */

export const ENTRY_KEY = 0;
export const ENTRY_CREDENTIAL = 1;
export const ENTRY_SCRIPT = 2;
export const ENTRY_CREDIT_CARD = 3;
export const ENTRY_PASSKEY = 4;
export const ENTRY_MCP = 5;
export const ENTRY_BANK_ACCOUNT = 7;
export const ENTRY_UNSUPPORTED = -1;

/** Whether the generic Entry flows apply: field view, reveal, copy, share and per-field grant. */
export function isGenericEntryType(type: number): boolean {
  return type !== ENTRY_MCP && type !== ENTRY_UNSUPPORTED;
}

/** Whether a share may carry this Entry's content; a passkey's private key never leaves the member. */
export function isReleasableEntryType(type: number): boolean {
  return isGenericEntryType(type) && type !== ENTRY_PASSKEY;
}

/** Whether an Agent may receive this Entry's content; a bank account is for its members only. */
export function isGrantableEntryType(type: number): boolean {
  return isReleasableEntryType(type) && type !== ENTRY_BANK_ACCOUNT;
}
