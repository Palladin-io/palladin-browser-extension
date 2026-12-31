import { describe, expect, it, vi } from 'vitest';
import { currentVaultPlaintext } from '@palladin/crypto';
import { INLINE_AUTOFILL_CHANNEL, isInlineAutofillCommand } from '@shared/messaging';
import { isSecretCandidate } from '@shared/messaging/secret-capture';
import { bankAccountMemberSecret } from './bank-account';
import { dispatchVaultCommand, fillInlineSelectedEntry, isManualEntrySaveInput, type VaultCommandDeps } from './commands';
import type { EntryMetadata } from './entry-metadata';
import { handleInlineAutofillContentMessage, InMemoryInlineAutofillRecency, type InlineAutofillDeps } from './inline-runtime';
import { sharedCopySecret } from './shared-copy';

const IBAN = 'PL61109010140000071219812874';
const secret = bankAccountMemberSecret({ schema: 'palladin.member-secret.v1', memberLabel: 'Main', description: null, icon: null, color: null,
  content: { iban: IBAN, accountHolder: 'Ada', bankName: null, bic: null, notes: null, customFields: [] } });
const account: EntryMetadata = { id: 'bank-1', vaultId: 'v', vaultName: 'Personal', name: 'Main', type: 7, username: 'PL61 •••• 2874', updatedAt: '1' };
const login: EntryMetadata = { id: 'login-1', vaultId: 'v', vaultName: 'Personal', name: 'Shop', type: 1, username: 'ada', urlDomain: 'shop.example.com', updatedAt: '1' };
const tab = { id: 7, url: 'https://shop.example.com/payout', documentId: 'd', browserDocumentId: 'b' };
function commandDeps(sendFill = vi.fn(async () => ({ ok: true as const })), url = tab.url): VaultCommandDeps {
  return { data: { refresh: vi.fn(), getMetadata: async () => [account, login], revealEntry: async () => secret } as unknown as VaultCommandDeps['data'],
    captureFillSession: () => () => {}, getActiveTab: async () => ({ ...tab, url }), openLoginTab: async () => null, sendFill,
    clipboard: { available: true, arm: vi.fn() } };
}

describe('bank account policy', () => {
  it('is accepted by the canonical encoder and closed to Agents', () => {
    expect(() => currentVaultPlaintext.encodeMemberSecret(secret)).not.toThrow();
    expect(new Set(Object.values(secret.agentFieldAccess))).toEqual(new Set(['never']));
    expect(secret).toMatchObject({ discoverable: false, agentLabel: null });
  });
  it('keeps a received copy closed to Agents too', () => {
    const field = (id: string, value: string) => ({ id, label: '', type: 'text', value });
    const copy = { schema: 'palladin.entry-share.v1', title: 'Main', entryType: 'bankAccount', fields: [field('bankAccount.iban', IBAN), field('bankAccount.bic', 'WBKPPLPP'), { ...field('custom:12345678', 'x'), label: 'Branch' }] };
    const saved = sharedCopySecret(copy);
    expect(saved).toMatchObject({ entryType: 'bankAccount', discoverable: false, agentLabel: null, content: { iban: IBAN, bic: 'WBKPPLPP', accountHolder: null } });
    expect(new Set(Object.values(saved.agentFieldAccess))).toEqual(new Set(['never']));
    expect(() => sharedCopySecret({ ...copy, fields: [field('bankAccount.iban', 'PL00')] })).toThrow();
  });
  it('validates typed and captured accounts at the worker boundary', () => {
    const entry = { entryType: 'bankAccount', label: 'Main', iban: IBAN };
    expect(isManualEntrySaveInput({ ...entry, accountHolder: 'Ada', bic: 'WBKPPLPP' })).toBe(true);
    for (const patch of [{ iban: `${IBAN.slice(0, -1)}5` }, { bic: 'WRONG' }, { cardNumber: '1' }]) expect(isManualEntrySaveInput({ ...entry, ...patch })).toBe(false);
    expect(isSecretCandidate({ kind: 'bankAccount', iban: IBAN })).toBe(true);
    for (const patch of [{ iban: 'PL61' }, { accountHolder: '' }, { cvv: '123' }]) expect(isSecretCandidate({ kind: 'bankAccount', iban: IBAN, ...patch })).toBe(false);
  });
});

describe('bank account fill', () => {
  it('binds the popup action to the exact live HTTPS host', async () => {
    const sendFill = vi.fn(async () => ({ ok: true as const }));
    const command = { type: 'vault/fill', vaultId: 'v', entryId: 'bank-1' } as const;
    expect(await dispatchVaultCommand(commandDeps(sendFill), command)).toEqual({ ok: true, fill: { status: 'filled' } });
    expect((sendFill.mock.calls[0] as unknown[]).slice(1, 4)).toEqual(['shop.example.com', [{ kind: 'iban', value: IBAN }], false]);
    sendFill.mockClear();
    expect(await dispatchVaultCommand(commandDeps(sendFill, 'http://shop.example.com/'), command)).toMatchObject({ fill: { status: 'blocked' } });
    expect(sendFill).not.toHaveBeenCalled();
  });
  it('never lets the IBAN purpose release another type, nor a login fill release an account', async () => {
    const sendFill = vi.fn(async () => ({ ok: true as const })); const deps = commandDeps(sendFill);
    const run = (id: string, intent: 'manual' | 'automatic', purpose?: 'iban') => fillInlineSelectedEntry(deps, tab, 'v', id, 'exact', 'iban-1', intent, purpose);
    for (const result of [await run('login-1', 'manual', 'iban'), await run('bank-1', 'automatic', 'iban'), await run('bank-1', 'manual')])
      expect(result).toEqual({ status: 'blocked', reason: 'not-fillable' });
    expect(sendFill).not.toHaveBeenCalled();
    expect(await run('bank-1', 'manual', 'iban')).toEqual({ status: 'filled' });
  });
});

describe('bank account suggestions', () => {
  const sender = { id: 'ext', frameId: 0, url: tab.url, documentId: 'b', tab: { id: 7, url: tab.url } } as chrome.runtime.MessageSender;
  const list = { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', purpose: 'iban', documentId: 'a'.repeat(32) } as const;
  const fill = { ...list, type: 'inline/fill', intent: 'manual', scope: 'exact', vaultId: 'v', entryId: 'bank-1', loginTargetId: 'iban-1' } as const;
  const deps = (patch: Partial<InlineAutofillDeps> = {}): InlineAutofillDeps => ({ getStatus: async () => 'unlocked', getMetadata: async () => [login, account], fill: vi.fn(async () => ({ status: 'filled' as const })), ...patch });

  it('lists only accounts, by their shortened number', async () => {
    expect(await handleInlineAutofillContentMessage(deps(), list, sender, 'ext')).toEqual({ ok: true, kind: 'suggestions', status: 'ready', entries: [
      { kind: 'bankAccount', vaultId: 'v', entryId: 'bank-1', name: 'Main', username: 'PL61 •••• 2874', vaultName: 'Personal', urlDomain: 'shop.example.com', updatedAt: '1', match: 'exact' }] });
    const logins = await handleInlineAutofillContentMessage(deps(), { channel: list.channel, type: list.type, documentId: list.documentId }, sender, 'ext');
    expect(JSON.stringify(logins)).not.toContain('bank-1');
  });
  it('answers no frame, no HTTP page and no locked session', async () => {
    const service = deps();
    for (const other of [{ ...sender, frameId: 3 }, { ...sender, url: 'http://shop.example.com/', tab: { id: 7, url: 'http://shop.example.com/' } }])
      for (const command of [list, fill]) expect(await handleInlineAutofillContentMessage(service, command, other as chrome.runtime.MessageSender, 'ext')).toEqual({ ok: false, code: 'unavailable' });
    const locked = deps({ getStatus: async () => 'locked' });
    expect(await handleInlineAutofillContentMessage(locked, list, sender, 'ext')).toMatchObject({ status: 'locked', entries: [] });
    expect(await handleInlineAutofillContentMessage(locked, fill, sender, 'ext')).toMatchObject({ status: 'blocked' });
    expect(service.fill).not.toHaveBeenCalled(); expect(locked.fill).not.toHaveBeenCalled();
  });
  it('fills an explicit choice without remembering it for the site', async () => {
    const recency = new InMemoryInlineAutofillRecency(); const service = deps({ recency });
    expect(await handleInlineAutofillContentMessage(service, fill, sender, 'ext')).toEqual({ ok: true, kind: 'fill', status: 'filled' });
    expect(vi.mocked(service.fill).mock.calls[0]!.slice(1)).toEqual(['v', 'bank-1', 'exact', 'iban-1', 'manual', 'iban']);
    expect(recency.preferred(tab.url)).toBeNull(); expect(recency.preferredForTab(7, tab.url)).toBeNull();
    expect(isInlineAutofillCommand({ ...fill, intent: 'automatic' })).toBe(false);
    expect(isInlineAutofillCommand({ ...fill, scope: 'related' })).toBe(false);
  });
});
