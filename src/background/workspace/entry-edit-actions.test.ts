import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createCapturedCredentialSecret, type currentVaultPlaintext } from '@palladin/crypto';
import { generateAgentKeyPair } from '@palladin/crypto-testing';
import { FakeMcpVault } from '../../test/fake-mcp-vault';
import { VAULT } from '../../test/fake-vault-keys';
import { isSignInMethodInputs, mutateSignInMethod } from '../../shared/signin/binding';
import type { WorkspaceResults } from '../../shared/workspace/commands';
import { newKeySecret, newServerSecret } from '../mcp/vault';
import { bankAccountMemberSecret } from '../vault/bank-account';
import type { ManualEntrySaveInput } from '../vault/protocol2/service';
import { handleEntryEdit } from './entry-edit-actions';

vi.mock('../../shared/crypto/member-key', async () => (await import('../../test/fake-vault-keys')).memberKeyModule);
vi.mock('../vault/protocol2/vault-keys', async () => (await import('../../test/fake-vault-keys')).vaultKeysModule);

type MemberSecret = currentVaultPlaintext.MemberSecretV1;
type Loaded = WorkspaceResults['workspace/entry-edit-load'];

const id = (digit: number) => `custom:${String(digit).repeat(8)}-1111-4111-8111-111111111111`;
const PROVIDER_ENTRY = { vaultId: VAULT, entryId: '99999999-9999-4999-8999-999999999999' };
const ICON = { kind: 'publicAsset' as const, assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 3, url: 'https://assets.example.test/old.png' };
const NEW_ICON = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const common = { schema: 'palladin.member-secret.v1' as const, memberLabel: 'Stored', agentLabel: 'For agents', discoverable: true, description: 'About', icon: null, color: '#123456' };
const access = (names: string[], open: Record<string, 'discovery' | 'onGrantValue' | 'onGrantDerived' | 'onGrantRuntime'> = {}) => ({
  ...Object.fromEntries(['memberLabel', 'agentLabel', 'description', 'icon', 'color', 'entryType', 'notes', ...names].map(name => [name, 'never' as const])),
  agentLabel: 'discovery' as const, entryType: 'discovery' as const, ...open,
});

const credential = (): MemberSecret => {
  const base = createCapturedCredentialSecret({ label: 'Stored', username: 'ada', password: ' old password ', url: 'https://accounts.example.com/login', urlDomain: 'accounts.example.com' });
  const secret: MemberSecret = {
    ...base, agentLabel: 'For agents', description: 'About', icon: ICON,
    agentFieldAccess: { ...base.agentFieldAccess, [id(1)]: 'onGrantValue', [id(2)]: 'never', [id(3)]: 'onGrantDerived' },
    content: { ...base.content, notes: 'Note ', totp: { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, issuer: null, account: null }, customFields: [
      { id: id(1), label: 'Team', type: 'text', value: 'Design' },
      { id: id(2), label: 'L'.repeat(100), type: 'text', value: 'label over the limit of the form' },
      { id: id(3), label: 'Second factor', type: 'totp', value: { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA256', digits: 8, period: 60, issuer: null, account: null } },
    ] },
  };
  return mutateSignInMethod(secret, null, { provider: 'google', account: 'ada@example.com', entry: PROVIDER_ENTRY }, 'Sign-in method', true, () => id(4).slice(7));
};
const script = (): MemberSecret => ({
  ...common, entryType: 'script', agentFieldAccess: access(['script.source', 'script.interpreter', 'script.refs'], { 'script.source': 'onGrantRuntime', 'script.refs': 'onGrantRuntime', 'script.interpreter': 'discovery' }),
  content: { source: 'echo 1\n', interpreter: 'bash', refs: [{ env: 'TOKEN', vaultId: VAULT, entryId: PROVIDER_ENTRY.entryId, fieldId: 'key.value' }], notes: null, customFields: [] },
});
const card = (): MemberSecret => ({
  ...common, agentLabel: null, discoverable: false, entryType: 'creditCard',
  agentFieldAccess: { ...access(['creditCard.cardholderName', 'creditCard.cardNumber', 'creditCard.cvv', 'creditCard.expiryMonth', 'creditCard.expiryYear', 'creditCard.billingAddress']), agentLabel: 'never', entryType: 'never' },
  content: { cardholderName: 'Ada Example', cardNumber: '4111111111111111', cvv: '123', expiryMonth: '12', expiryYear: '2031', billingAddress: 'Street 1', notes: null, customFields: [] },
});
const bank = (): MemberSecret => bankAccountMemberSecret({ schema: common.schema, memberLabel: 'Stored', description: 'About', icon: null, color: null,
  content: { iban: 'PL61109010140000071219812874', accountHolder: 'Ada', bankName: null, bic: null, notes: null, customFields: [] } });
const key = (): MemberSecret => {
  const base = newKeySecret('Stored', 'line one\nline two');
  return { ...base, agentLabel: 'Stored', discoverable: true, agentFieldAccess: { ...base.agentFieldAccess, agentLabel: 'discovery', entryType: 'discovery' } };
};

let vault: FakeMcpVault;
const changed = vi.fn();
beforeEach(() => {
  changed.mockClear();
  vault = new FakeMcpVault({ clear: () => undefined, handle: (command, operation) =>
    handleEntryEdit({ vaults: vault.vaults, data: vault.data, accessToken: () => vault.session.getAccessToken(), changed }, command, operation) });
});
const load = (entryId: string) => vault.service.handle({ type: 'workspace/entry-edit-load', vaultId: VAULT, entryId });
const opened = async (entryId: string) => { const reply = await load(entryId); if (!reply?.ok) throw new Error(reply?.code); return reply.data as Loaded; };
const save = (entryId: string, revision: string, entry: unknown) => vault.service.handle({ type: 'workspace/entry-edit-save', vaultId: VAULT, entryId, revision, entry });
/** Loads, applies the change of the member and saves; answers with what is stored then. */
async function edit(secret: MemberSecret, change: (entry: ManualEntrySaveInput) => object): Promise<MemberSecret> {
  const entryId = await vault.addEntry(secret);
  const { revision, entry } = await opened(entryId);
  await expect(save(entryId, revision, { ...entry, ...change(entry) })).resolves.toEqual({ ok: true, data: null });
  return vault.open(entryId);
}

describe('entry editing', () => {
  it.each([['credential', credential], ['key', key], ['script', script], ['creditCard', card], ['bankAccount', bank]] as const)(
    'stores a %s that was saved without a change exactly as it was', async (_type, make) => {
      const stored = await vault.open(await vault.addEntry(make()));
      expect(await edit(make(), () => ({}))).toEqual(stored);
      expect(changed).toHaveBeenCalledOnce();
    });

  it('changes a Credential and keeps everything the form does not show', async () => {
    const stored = credential();
    const next = await edit(stored, () => ({ label: ' Renamed ', password: 'new password', notes: '' }));
    expect(next).toEqual({ ...stored, memberLabel: 'Renamed', content: { ...stored.content, password: 'new password', notes: null } });
  });

  it('lets the name for Agents follow a rename only when both were the same', async () => {
    expect(await edit(key(), () => ({ label: 'Renamed' }))).toMatchObject({ memberLabel: 'Renamed', agentLabel: 'Renamed', content: { value: 'line one\nline two' } });
    expect(await edit(script(), () => ({ label: 'Renamed' }))).toMatchObject({ memberLabel: 'Renamed', agentLabel: 'For agents' });
  });

  it('gives Agents no access to a new field, keeps that of an old one and leaves unseen fields in place', async () => {
    const next = await edit(credential(), ({ customFields }) => ({ customFields: [
      { ...customFields![0], value: 'Research' }, { id: id(5), label: ' New ', type: 'concealed', value: 'added' },
    ] }));
    expect(next.content.customFields.map(field => [field.id, field.label.trim()])).toEqual([[id(1), 'Team'], [id(2), 'L'.repeat(100)], [id(5), 'New'], [id(4), 'Sign-in method']]);
    expect(next.agentFieldAccess).toMatchObject({ [id(1)]: 'onGrantValue', [id(2)]: 'never', [id(5)]: 'never', [id(4)]: 'discovery' });
    expect(next.agentFieldAccess).not.toHaveProperty([id(3)]);
  });

  it('keeps the link of a sign-in method only with an unchanged provider and account', async () => {
    const methodOf = (secret: MemberSecret) => secret.content.customFields.find(field => field.id === id(4))?.value;
    const methods = (change: object) => (entry: ManualEntrySaveInput) => ({ signInMethods: (entry as Extract<ManualEntrySaveInput, { entryType: 'credential' }>).signInMethods!.map(method => ({ ...method, ...change })) });
    const hidden = await edit(credential(), methods({ agentVisible: false }));
    expect(methodOf(hidden)).toMatchObject({ account: 'ada@example.com', entry: PROVIDER_ENTRY });
    expect(hidden.agentFieldAccess[id(4)]).toBe('never');
    expect(methodOf(await edit(credential(), methods({ account: 'grace@example.com' })))).toMatchObject({ account: 'grace@example.com', entry: null });
    expect(methodOf(await edit(credential(), () => ({ signInMethods: [] })))).toBeUndefined();
  });

  it('follows a new address with the host and its automatic icon, and refuses one that is not a public HTTPS site', async () => {
    vault.icons.set('accounts.example.com', ICON.assetId);
    vault.icons.set('new.example.com', NEW_ICON);
    expect(await edit(credential(), () => ({ url: 'https://new.example.com/' }))).toMatchObject({
      icon: { assetId: NEW_ICON }, content: { url: 'https://new.example.com/', urlDomain: 'new.example.com' } });
    vault.icons.clear();
    expect(await edit(credential(), () => ({ url: 'https://new.example.com/' }))).toMatchObject({ icon: ICON });
    const entryId = await vault.addEntry(credential());
    const { revision, entry } = await opened(entryId);
    await expect(save(entryId, revision, { ...entry, url: 'http://new.example.com/' })).resolves.toMatchObject({ ok: false });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('changes the icon and colour only when the member did', async () => {
    expect(await edit(script(), () => ({ icon: 'code', color: '#E54645' }))).toMatchObject({ icon: { kind: 'glyph', value: 'code' }, color: '#E54645' });
    expect(await edit({ ...script(), icon: { kind: 'glyph', value: 'code' } }, () => ({ icon: undefined }))).toMatchObject({ icon: null, color: '#123456' });
  });

  it('adds and removes a card code together with its access rule', async () => {
    const without = await edit(card(), () => ({ cvv: undefined, cardNumber: '5555 5555 5555 4444' }));
    expect(without.content).toMatchObject({ cardNumber: '5555555555554444' });
    expect(without.content).not.toHaveProperty('cvv');
    expect(without.agentFieldAccess).not.toHaveProperty(['creditCard.cvv']);
    const again = await edit(without, () => ({ cvv: '999' }));
    expect(again).toMatchObject({ content: { cvv: '999' } });
    expect(again.agentFieldAccess['creditCard.cvv']).toBe('never');
  });

  it('wraps an active access again for the new revision', async () => {
    const secret: MemberSecret = { ...key(), agentFieldAccess: { ...key().agentFieldAccess, 'key.value': 'onGrantValue' } };
    const entryId = await vault.addEntry(secret);
    const agent = generateAgentKeyPair();
    vault.activeGrants = [{ id: '66666666-6666-4666-8666-666666666666', vaultId: VAULT, type: 'granular', agentId: '77777777-7777-4777-8777-777777777777', agentAccessEpoch: 1,
      agentPublicKey: Buffer.from(agent.publicKey).toString('base64'), agentKeySuiteId: agent.keySuiteId, recipientAgentKeyVersion: 1, methods: 'get', entryId,
      entryScopes: [{ entryId, fieldIds: ['key.value'], grantEnvelopeRevision: '4', grantKeyVersion: 2 }], scriptScopes: [], scriptPackageRevision: null, expiresAt: null, queryLimit: null, queryCount: null }];
    const { revision, entry } = await opened(entryId);
    await expect(save(entryId, revision, { ...entry, value: 'rotated' })).resolves.toMatchObject({ ok: true });
    expect(vault.sent('PUT', entryId)[0]!.body).toMatchObject({ baseRevision: '1', deliveryPolicy: 'standard', grantEnvelopes: [{ descriptor: { resourceRevision: '5', keyVersion: 3, binding: { entryRevision: '2' } } }] });
  });
});

describe('entry editing refuses', () => {
  it('to overwrite a newer revision, and an older one the API brings back', async () => {
    const entryId = await vault.addEntry(key());
    const { revision, entry } = await opened(entryId);
    const old = vault.detail(entryId);
    await expect(save(entryId, revision, { ...entry, value: 'second' })).resolves.toMatchObject({ ok: true });
    await expect(save(entryId, revision, { ...entry, value: 'third' })).resolves.toEqual({ ok: false, code: 'conflict' });
    vault.replayed.set(entryId, old);
    await expect(load(entryId)).resolves.toEqual({ ok: false, code: 'older-data' });
    await expect(save(entryId, revision, { ...entry, value: 'third' })).resolves.toEqual({ ok: false, code: 'older-data' });
    vault.replayed.clear();
    expect(await vault.open(entryId)).toMatchObject({ content: { value: 'second' } });
    expect(vault.sent('PUT', entryId)).toHaveLength(1);
  });

  it('a member without permission, before any value leaves the worker', async () => {
    const entryId = await vault.addEntry(key());
    vault.permissions = 4;
    await expect(load(entryId)).resolves.toEqual({ ok: false, code: 'forbidden' });
    await expect(save(entryId, '1', { entryType: 'key', label: 'A', value: 'b' })).resolves.toEqual({ ok: false, code: 'forbidden' });
  });

  it('another type, a malformed form and the ID of a field the form does not show', async () => {
    const entryId = await vault.addEntry(credential());
    const { revision, entry } = await opened(entryId);
    for (const bad of [{ entryType: 'key', label: 'A', value: 'b' }, { ...entry, label: ' ' }, { ...entry, agentFieldAccess: {} }, null,
      { ...entry, customFields: [{ id: id(2), label: 'Taken', type: 'text', value: 'x' }] }]) {
      await expect(save(entryId, revision, bad)).resolves.toMatchObject({ ok: false });
    }
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('an Entry the form cannot hold', async () => {
    const server = newServerSecret('Server', { url: 'https://mcp.example.com/mcp', host: 'mcp.example.com', auth: { kind: 'header', headerName: 'X-Key', prefix: '', keyEntryId: PROVIDER_ENTRY.entryId }, extraHeaders: [] }, null, null);
    const long: MemberSecret = { ...key(), content: { ...key().content as Extract<MemberSecret, { entryType: 'key' }>['content'], notes: 'n'.repeat(4097) } } as MemberSecret;
    for (const secret of [server, long]) await expect(load(await vault.addEntry(secret))).resolves.toEqual({ ok: false, code: 'edit-in-panel' });
  });

  it('to answer after a lock', async () => {
    const entryId = await vault.addEntry(key());
    const pending = load(entryId);
    vault.lock();
    await expect(pending).resolves.toEqual({ ok: false, code: 'locked' });
  });
});

it('shows the form no link to a provider Entry', async () => {
  const { entry } = await opened(await vault.addEntry(credential()));
  expect(isSignInMethodInputs((entry as { signInMethods?: unknown }).signInMethods)).toBe(true);
  expect(JSON.stringify(entry)).not.toContain(PROVIDER_ENTRY.entryId);
});
