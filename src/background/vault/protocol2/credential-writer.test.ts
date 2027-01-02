import { memberKeyHandle } from '../../../test/key-handles';
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MemberSecretV1 } from '@palladin/crypto'
import { createCapturedCredentialSecret, KEY_WRAPPER_SUITE } from '@palladin/crypto'
import type { MemberKey } from '@shared/crypto/member-key'
import { Protocol2CredentialWriter } from './credential-writer'
import type { CredentialWriterDeps } from './credential-writer'
import type { CredentialWriteTarget } from '../../capture/credential-coordinator'
import type { EntryGrantContext } from './grant-context'
import { VaultKeyEpochFloor } from './key-epoch-floor'
import { VaultClientError } from '../transport'

const cryptoMocks = vi.hoisted(() => ({
  openMemberVaultProjection: vi.fn(), openCurrentMemberSecret: vi.fn(), openVaultDerivedKey: vi.fn(),
  sealCanonicalCredentialEntry: vi.fn(), buildCanonicalGrantEnvelope: vi.fn(), buildCanonicalGrantEnvelopeV5: vi.fn(),
  buildCanonicalScriptExecutionManifest: vi.fn(), sealCanonicalScriptExecutionPackage: vi.fn(), wipe: vi.fn(),
  openVaultSigningKey: vi.fn(), vaultSigningPublication: vi.fn(),
}))
vi.mock('@palladin/crypto', async (original) => ({ ...await original<typeof import('@palladin/crypto')>(), ...cryptoMocks }))
vi.mock('@shared/crypto/member-key', () => ({
  openMemberVaultProjection: (...args: unknown[]) => (cryptoMocks.openMemberVaultProjection as (...a: unknown[]) => unknown)(...args),
}))

const VAULT = '11111111-1111-4111-8111-111111111111'
const ENTRY = '22222222-2222-4222-8222-222222222222'
const ORG = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'
const SCRIPT = '55555555-5555-4555-8555-555555555555'
const url = 'https://accounts.example.com/login'
const credential = { kind: 'password-change' as const, username: 'alice', password: 'new-pass', previousPassword: 'old-pass' }
const secret = createCapturedCredentialSecret({ label: 'Alice', username: 'alice', password: 'old-pass',
  url: 'https://accounts.example.com', urlDomain: 'accounts.example.com' })
const target: Extract<CredentialWriteTarget, { action: 'update' }> = {
  action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '4', label: 'Alice', vaultLabel: 'Personal',
  exactAccount: true, previousPasswordMatches: true,
}
const detail = { organizationId: ORG, vaultId: VAULT, id: ENTRY, state: 'active', currentRevision: '4',
  memberIndexRevision: '4', agentDiscoveryRevisionHighWatermark: '2', currentKeyVersion: 4,
  deliveryPolicy: 'injectOnly', entryKey: {}, memberSecret: {} }
const grant: EntryGrantContext = {
  id: '66666666-6666-4666-8666-666666666666', vaultId: VAULT, type: 'granular',
  agentId: '77777777-7777-4777-8777-777777777777', agentAccessEpoch: 2,
  agentPublicKey: 'AQ==', agentKeySuiteId: KEY_WRAPPER_SUITE.active, recipientAgentKeyVersion: 3, methods: 'exec, inject', entryId: ENTRY,
  entryScopes: [{ entryId: ENTRY, fieldIds: ['credential.password', 'credential.notes'], grantEnvelopeRevision: '8', grantKeyVersion: 2 }],
  scriptScopes: [], scriptPackageRevision: null, expiresAt: '2030-01-01T00:00:00Z', queryLimit: 20, queryCount: 3,
}

describe('captured Credential canonical writer', () => {
  let writer: Protocol2CredentialWriter
  let memberKey: MemberKey | null
  let keyEpochFloor: VaultKeyEpochFloor
  const client = {
    listVaults: vi.fn(), getVault: vi.fn(), getEntry: vi.fn(), getActiveGrants: vi.fn(),
    issueEntryCreationChallenge: vi.fn(), createEntry: vi.fn(), updateEntry: vi.fn(), resolveWebsiteIcon: vi.fn(),
  }
  const data = { refresh: vi.fn(), refreshAfterWrite: vi.fn(), getMetadata: vi.fn() }
  const canWrite = vi.fn()
  let vaultKeyHandle: { free: ReturnType<typeof vi.fn> }
  let discoveryKeyHandle: { free: ReturnType<typeof vi.fn> }
  const authorized = vi.fn()

  it('requires a target choice for ambiguous exact-host accounts instead of defaulting to creation', async () => {
    data.refresh.mockResolvedValue([{ id: ENTRY, vaultId: VAULT, type: 1, urlDomain: 'accounts.example.com' },
      { id: ENTRY, vaultId: VAULT, type: 1, urlDomain: 'accounts.example.com' }]);
    const choices = await writer.choices({ ...credential, kind: 'registration', username: 'new-account' }, url);
    expect(choices.defaultIndex).toBeNull();
    expect(choices.targets.every(item => item.action === 'update')).toBe(true);
  });

  it('encrypts complete native review edits while retaining the existing TOTP', async () => {
    const totp = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30, issuer: null, account: null };
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue({ ...secret, content: { ...secret.content, totp } });
    await writer.save(credential, url, target, authorized, { entryType: 'credential', label: 'Edited', username: 'alice',
      password: 'edited-password', url: 'https://accounts.example.com/settings', notes: 'Private note',
      customFields: [{ id: 'custom:11111111-1111-4111-8111-111111111111', label: 'Extra', type: 'concealed', value: 'private-value' }] });
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]?.[1]).toMatchObject({ memberLabel: 'Edited', content: {
      password: 'edited-password', url: 'https://accounts.example.com/settings', notes: 'Private note', totp,
      customFields: [{ id: 'custom:11111111-1111-4111-8111-111111111111', value: 'private-value' }] } });
  });

  beforeEach(() => {
    vi.resetAllMocks()
    memberKey = { memberKeyVersion: 1, privateKey: memberKeyHandle() }
    client.resolveWebsiteIcon.mockResolvedValue(null)
    client.listVaults.mockResolvedValue([{ id: VAULT }])
    client.getVault.mockResolvedValue({ id: VAULT, organizationId: ORG, isDefault: true,
      currentKeyEpoch: { vaultKeyVersion: 1, vdkVersion: 1, manifestSigningKeyVersion: 2 },
      memberKeyGeneration: 1, discoveryKey: {}, vaultPrivateKeys: [{ descriptor: { purpose: 4, keyVersion: 2, scope: { organizationId: ORG, vaultId: VAULT } } }] })
    client.getEntry.mockResolvedValue(detail)
    client.getActiveGrants.mockResolvedValue([])
    client.issueEntryCreationChallenge.mockResolvedValue(ENTRY)
    client.createEntry.mockResolvedValue({ id: ENTRY, currentRevision: '1' })
    client.updateEntry.mockResolvedValue({ currentRevision: '5' })
    data.refresh.mockResolvedValue([{ vaultId: VAULT, id: ENTRY, type: 1, urlDomain: 'accounts.example.com', username: 'alice' }])
    vaultKeyHandle = { free: vi.fn() }
    cryptoMocks.openMemberVaultProjection.mockResolvedValue({ vaultKey: vaultKeyHandle, metadata: { name: 'Personal' } })
    discoveryKeyHandle = { free: vi.fn() }
    cryptoMocks.openVaultDerivedKey.mockReturnValue(discoveryKeyHandle)
    cryptoMocks.openVaultSigningKey.mockReturnValue({ free: vi.fn() })
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue(secret)
    cryptoMocks.sealCanonicalCredentialEntry.mockResolvedValue({ entryKey: {}, memberSecret: {}, memberIndex: {}, agentDiscovery: {} })
    cryptoMocks.buildCanonicalGrantEnvelope.mockResolvedValue({ ciphertext: 'grant-envelope' })
    cryptoMocks.buildCanonicalGrantEnvelopeV5.mockResolvedValue({ ciphertext: 'grant-envelope-v5' })
    cryptoMocks.buildCanonicalScriptExecutionManifest.mockReturnValue({ contractVersion: 1 })
    cryptoMocks.sealCanonicalScriptExecutionPackage.mockResolvedValue({ ciphertext: 'script-package' })
    canWrite.mockResolvedValue(true)
    authorized.mockResolvedValue(true)
    keyEpochFloor = new VaultKeyEpochFloor()
    writer = new Protocol2CredentialWriter({
      client, data, canWrite, keyEpochFloor, session: { getUserId: async () => USER, getMemberKey: () => memberKey,
        getAccessToken: async () => 'token', refreshAccessToken: async () => 'refreshed' },
    } as unknown as CredentialWriterDeps)
  })

  it('lists exact-host Credentials without choosing an account from the URI', async () => {
    const result = await writer.totpChoices(url)
    expect(result.filter(x => x.action === 'update')).toMatchObject([{ entryId: ENTRY, revision: '4', hasTotp: false }])
    expect((await writer.totpChoices('https://regional.example.com')).filter(x => x.action === 'update')).toEqual([])
  })
  it.each(['https://unrelated.test/setup', 'https://regional.example.com/setup'])('offers a manually chosen Credential across domains with confirmation: %s', async source => {
    const totp = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30, issuer: null, account: null }
    const choices = await writer.totpChoices(source, { id: ENTRY, vaultId: VAULT })
    const chosen = choices.find(item => item.action === 'update')!
    expect(chosen).toMatchObject({ entryId: ENTRY, domainMismatch: true })
    await expect(writer.saveTotp(totp, source, chosen, authorized)).rejects.toThrow()
    expect(client.updateEntry).not.toHaveBeenCalled()
    await writer.saveTotp(totp, source, chosen, authorized, undefined, true)
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]![1]).toEqual({ ...secret, content: { ...secret.content, totp } })
  })
  it('offers a selected Credential without a saved domain and preserves that empty domain', async () => {
    const withoutDomain = { ...secret, content: { ...secret.content, url: '', urlDomain: '' } }
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue(withoutDomain)
    data.refresh.mockResolvedValue([{ vaultId: VAULT, id: ENTRY, type: 1, urlDomain: '' }])
    const choices = await writer.totpChoices(url, { id: ENTRY, vaultId: VAULT })
    expect(choices).toMatchObject([{ entryId: ENTRY, domainMismatch: true }])
    const totp = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30, issuer: null, account: null }
    await writer.saveTotp(totp, url, choices[0]!, authorized, undefined, true)
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]![1]).toEqual({ ...withoutDomain, content: { ...withoutDomain.content, totp } })
  })
  it('updates only TOTP and preserves delivery policy and active grants', async () => {
    client.getActiveGrants.mockResolvedValue([grant])
    const totp = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30, issuer: null, account: null }
    await writer.saveTotp(totp, url, { action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '4', label: 'Alice', vaultLabel: 'Personal', hasTotp: false }, authorized)
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]![1]).toEqual({ ...secret, content: { ...secret.content, totp } })
    expect(client.updateEntry.mock.calls[0]![1]).toMatchObject({ baseRevision: '4', deliveryPolicy: 'injectOnly', grantEnvelopes: [{ ciphertext: 'grant-envelope' }] })
  })
  it('does not create a revision for the same TOTP configuration', async () => {
    const totp = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30, issuer: null, account: null }
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue({ ...secret, content: { ...secret.content, totp } })
    await writer.saveTotp(totp, url, { action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '4', label: 'Alice', vaultLabel: 'Personal', hasTotp: true }, authorized)
    expect(client.updateEntry).not.toHaveBeenCalled()
  })
  it('rejects a changed TOTP target revision before writing', async () => {
    const totp = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6 as const, period: 30, issuer: null, account: null }
    await expect(writer.saveTotp(totp, url, { action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '3', label: 'Alice', vaultLabel: 'Personal', hasTotp: false }, authorized)).rejects.toThrow()
    expect(client.updateEntry).not.toHaveBeenCalled()
  })
  it('preselects a single exact-host target for login and registration', async () => {
    expect((await writer.choices(credential, url)).defaultIndex).toBe(0)
    expect((await writer.choices({ ...credential, kind: 'registration', previousPassword: null }, url)).defaultIndex).toBe(0)
  })
  it('requires a choice for ambiguous host matches and suppresses identical credentials', async () => {
    const entries = await data.refresh()
    data.refresh.mockResolvedValue([...entries, { ...entries[0], id: ENTRY }])
    expect((await writer.choices(credential, url)).defaultIndex).toBeNull()
    expect((await writer.choices({ ...credential, username: 'bob' }, url)).defaultIndex).toBeNull()
    expect((await writer.choices({ ...credential, password: 'old-pass' }, url)).identical).toBe(true)
  })
  it('compares only the password when a login page does not name the account', async () => {
    const passwordOnly = { kind: 'login' as const, username: '', previousPassword: null }
    expect((await writer.choices({ ...passwordOnly, password: 'old-pass' }, url)).identical).toBe(true)
    expect(await writer.choices({ ...passwordOnly, password: 'different-pass' }, url)).toMatchObject({
      identical: false, targets: [{ action: 'update', entryId: ENTRY, exactAccount: false }], defaultIndex: 0 })
  })
  it('offers read-only accounts no target but still recognizes the login they used', async () => {
    canWrite.mockResolvedValue(false)
    expect(await writer.choices(credential, url)).toEqual({ identical: false, targets: [], defaultIndex: null })
    expect(await writer.choices({ ...credential, password: 'old-pass' }, url))
      .toEqual({ identical: true, identicalEntry: { vaultId: VAULT, entryId: ENTRY }, targets: [], defaultIndex: null })
  })
  // Synthetic matching regression for regional sign-in hosts. This does not
  // claim a replay of AWS authentication or inspect a real stored credential.
  it.each([false, true])('suppresses an identical related-host login even with a stale exact copy: %s', async staleExact => {
    const regional = 'https://us-west-2.signin.example.com/login'
    const related = createCapturedCredentialSecret({ label: 'Sign in', username: 'alice', password: 'same-pass',
      url: 'https://signin.example.com', urlDomain: 'signin.example.com' })
    data.refresh.mockResolvedValue([
      ...(staleExact ? [{ vaultId: VAULT, id: 'regional-entry', type: 1, urlDomain: 'us-west-2.signin.example.com' }] : []),
      { vaultId: VAULT, id: ENTRY, type: 1, urlDomain: 'signin.example.com' },
    ])
    client.getEntry.mockImplementation(async (_token, _vault, id) => ({ ...detail, id }))
    cryptoMocks.openCurrentMemberSecret.mockImplementation(async (_key, _envelope, _vaultKey, scope) =>
      scope.entryId === ENTRY ? related : { ...related, content: { ...related.content,
        password: 'stale-pass', urlDomain: 'us-west-2.signin.example.com' } })
    expect(await writer.choices({ kind: 'login', username: 'alice', password: 'same-pass', previousPassword: null }, regional))
      .toEqual({ identical: true, identicalEntry: { vaultId: VAULT, entryId: ENTRY }, targets: [], defaultIndex: null })
    expect(client.updateEntry).not.toHaveBeenCalled()
    expect(client.createEntry).not.toHaveBeenCalled()
  })
  it('names the exact-host Entry when a related copy of the same login comes first', async () => {
    data.refresh.mockResolvedValue([
      { vaultId: VAULT, id: 'related-entry', type: 1, urlDomain: 'example.com' },
      { vaultId: VAULT, id: ENTRY, type: 1, urlDomain: 'accounts.example.com' },
    ])
    client.getEntry.mockImplementation(async (_token, _vault, id) => ({ ...detail, id }))
    cryptoMocks.openCurrentMemberSecret.mockImplementation(async (_key, _envelope, _vaultKey, scope) =>
      scope.entryId === ENTRY ? secret : { ...secret, content: { ...secret.content, urlDomain: 'example.com' } })
    expect(await writer.choices({ kind: 'login', username: 'alice', password: 'old-pass', previousPassword: null }, url))
      .toMatchObject({ identical: true, identicalEntry: { vaultId: VAULT, entryId: ENTRY } })
  })
  it.each(['password', 'username', 'case', 'whitespace'])('does not suppress a related-host login with different %s', async difference => {
    const candidate = { kind: 'login' as const, username: 'alice', password: 'old-pass', previousPassword: null }
    if (difference === 'password') candidate.password = 'different-pass'
    if (difference === 'username') candidate.username = 'bob'
    if (difference === 'case') candidate.username = 'Alice'
    if (difference === 'whitespace') candidate.password = ' old-pass '
    expect(await writer.choices(candidate, 'https://regional.example.com/login')).toMatchObject({
      identical: false, targets: [{ action: 'create', vaultId: VAULT }], defaultIndex: 0,
    })
  })
  it.each(['https://login.other.test', 'https://other.github.io'])('never reads unrelated credentials for duplicate suppression on %s', async liveUrl => {
    data.refresh.mockResolvedValue([{ vaultId: VAULT, id: ENTRY, type: 1, urlDomain: 'tenant.github.io' }])
    expect((await writer.choices({ ...credential, kind: 'login', password: 'old-pass' }, liveUrl)).identical).toBe(false)
    expect(client.getEntry).not.toHaveBeenCalled()
    expect(cryptoMocks.openCurrentMemberSecret).not.toHaveBeenCalled()
  })
  it('keeps direct save restricted to the exact stored host', async () => {
    await expect(writer.save(credential, 'https://regional.example.com/login', target, authorized))
      .rejects.toThrow('Capture Entry scope changed')
    expect(client.updateEntry).not.toHaveBeenCalled()
  })
  it.each(['registration', 'password-change'] as const)('retains exact-host comparisons for %s', async kind => {
    expect(await writer.choices({ ...credential, kind, password: 'old-pass' }, 'https://regional.example.com/login'))
      .toMatchObject({ identical: false, targets: [{ action: 'create', vaultId: VAULT }], defaultIndex: 0 })
    expect(client.getEntry).not.toHaveBeenCalled()
  })
  it('checks the decrypted host before suppressing a related-site prompt', async () => {
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue({ ...secret, content: { ...secret.content, urlDomain: 'other.test' } })
    await expect(writer.choices({ ...credential, kind: 'login', password: 'old-pass' }, 'https://regional.example.com/login'))
      .rejects.toThrow('Capture Entry scope changed')
    expect(client.updateEntry).not.toHaveBeenCalled()
  })
  it('creates with canonical defaults in the selected vault without FULL per-entry fan-out', async () => {
    const result = await writer.save(credential, url,
      { action: 'create', vaultId: VAULT, label: 'Personal', vaultLabel: 'Personal' }, authorized)
    expect(result).toEqual({ action: 'created', revision: '1', vaultId: VAULT, entryId: ENTRY })
    const next = cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]![1] as MemberSecretV1
    expect(next).toMatchObject({ discoverable: true, agentFieldAccess: { 'credential.password': 'onGrantValue' },
      content: { password: 'new-pass', username: 'alice' } })
    expect(client.getActiveGrants).not.toHaveBeenCalled()
    expect(JSON.stringify(client.createEntry.mock.calls)).not.toContain('new-pass')
  })
  it.each(['www.reddit.com', 'accounts.example.com'])('seals the catalog icon for a captured registration on %s', async host => {
    const icon = { kind: 'publicAsset', assetId: ENTRY, revision: 2, url: 'https://assets.example.com/reddit.png' }
    client.resolveWebsiteIcon.mockResolvedValue(icon)
    await writer.save({ ...credential, kind: 'registration' }, `https://${host}/register?private=ignored`,
      { action: 'create', vaultId: VAULT, label: 'Personal', vaultLabel: 'Personal' }, authorized)
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]![1]).toMatchObject({ icon })
    expect(client.resolveWebsiteIcon).toHaveBeenCalledWith('token', host)
  })
  it('does not commit if the session locks during icon preparation', async () => {
    client.resolveWebsiteIcon.mockImplementation(async () => { memberKey = null; return null })
    await expect(writer.save(credential, url,
      { action: 'create', vaultId: VAULT, label: 'Personal', vaultLabel: 'Personal' }, authorized))
      .rejects.toThrow('Capture authorization changed')
    expect(client.createEntry).not.toHaveBeenCalled()
  })
  it('preserves all non-password fields, visibility policy, delivery policy and revision fences', async () => {
    const original = { ...secret, icon: { kind: 'glyph', value: 'key' }, description: 'preserve me', content: { ...secret.content, notes: 'keep notes' } }
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue(original)
    await writer.save(credential, url, target, authorized)
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]![1]).toEqual({ ...original,
      content: { ...original.content, password: 'new-pass' } })
    expect(client.updateEntry.mock.calls[0]![1]).toMatchObject({ baseRevision: '4', deliveryPolicy: 'injectOnly' })
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]![0]).toMatchObject({ revision: '5', entryKeyVersion: 5 })
  })
  it('atomically replaces GRANULAR envelopes while preserving scope and ignoring FULL fan-out', async () => {
    client.getActiveGrants.mockResolvedValue([{ ...grant, type: 'full' }, grant])
    await writer.save(credential, url, target, authorized)
    expect(cryptoMocks.buildCanonicalGrantEnvelope).toHaveBeenCalledTimes(1)
    expect(cryptoMocks.buildCanonicalGrantEnvelope).toHaveBeenCalledWith(expect.objectContaining({
      approvedFieldIds: ['credential.password', 'notes'], approvedMethods: 6, deliveryPolicy: 2,
      entryRevision: '5', grantEnvelopeRevision: '9', grantKeyVersion: 3, recipientKeyVersion: 3, remainingUses: 17,
    }))
    expect(client.updateEntry.mock.calls[0]![1].grantEnvelopes).toEqual([{ ciphertext: 'grant-envelope' }])
  })
  it.each(['all', 'selected', undefined])('refreshes captured credentials respecting field selection: %s', async (mode) => {
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue({ ...secret, agentFieldAccess: {
      ...secret.agentFieldAccess, 'credential.username': 'onGrantValue',
    } })
    client.getActiveGrants.mockResolvedValue([{ ...grant, entryScopes: [{ ...grant.entryScopes[0]!,
      fieldSelectionMode: mode, fieldIds: ['credential.password'],
      selectedFieldIds: mode === 'selected' ? ['credential.password', 'credential.username'] : [],
    }] }])
    await writer.save(credential, url, target, authorized)
    const ids = cryptoMocks.buildCanonicalGrantEnvelope.mock.calls[0]![0].approvedFieldIds
    expect(ids).toContain('credential.password')
    if (mode === undefined) expect(ids).toEqual(['credential.password'])
    else expect(ids).toContain('credential.username')
    if (mode === 'selected') expect(ids).toHaveLength(2)
    expect(cryptoMocks.buildCanonicalGrantEnvelope).toHaveBeenCalledWith(expect.objectContaining({
      approvedMethods: 6, remainingUses: 17, expiresAt: grant.expiresAt,
    }))
  })
  it('rebuilds a complete dependent ScriptExecution package with the updated Credential revision', async () => {
    client.getActiveGrants.mockResolvedValue([{ ...grant, type: 'scriptExecution', scriptPackageRevision: '3',
      scriptScopes: [{ entryId: SCRIPT, entryRevision: '1', isScript: true }, { entryId: ENTRY, entryRevision: '4', isScript: false }] }])
    const scriptSecret: MemberSecretV1 = { ...secret, entryType: 'script', content: {
      source: 'echo ok', interpreter: 'bash', refs: [{ env: 'PASSWORD', vaultId: VAULT, entryId: ENTRY, fieldId: 'credential.password' }],
      notes: null, customFields: [],
    } }
    client.getEntry.mockImplementation(async (_token, _vault, id) => ({ ...detail, id }))
    cryptoMocks.openCurrentMemberSecret.mockResolvedValueOnce(secret).mockResolvedValueOnce(scriptSecret)
    await writer.save(credential, url, target, authorized)
    expect(cryptoMocks.buildCanonicalScriptExecutionManifest).toHaveBeenCalledWith(expect.objectContaining({ referenceRevisions: { [ENTRY]: '5' } }))
    expect(cryptoMocks.sealCanonicalScriptExecutionPackage).toHaveBeenCalledWith(expect.objectContaining({
      packageRevision: '4', entries: [expect.objectContaining({ entryId: ENTRY, entryRevision: '5' })],
    }))
    expect(client.updateEntry.mock.calls[0]![1].scriptGrantPackages).toEqual([{ ciphertext: 'script-package' }])
  })
  it('re-seals an all-fields Hermes grant in GrantPayload v5 with a custom field added in this edit', async () => {
    const added = 'custom:22222222-2222-4222-8222-222222222222'
    client.getActiveGrants.mockResolvedValue([{ ...grant, methods: 'Inject, Hermes',
      entryScopes: [{ ...grant.entryScopes[0]!, fieldSelectionMode: 'all', fieldIds: ['credential.password'] }] }])
    await writer.save(credential, url, target, authorized, { entryType: 'credential', label: 'Alice', username: 'alice',
      password: 'new-pass', url: 'https://accounts.example.com', notes: '',
      customFields: [{ id: added, label: 'Added later', type: 'concealed', value: 'synthetic-added' }] })
    expect(cryptoMocks.buildCanonicalGrantEnvelope).not.toHaveBeenCalled()
    expect(cryptoMocks.buildCanonicalGrantEnvelopeV5).toHaveBeenCalledWith(expect.objectContaining({ approvedMethods: 20 }))
    expect(cryptoMocks.sealCanonicalCredentialEntry.mock.calls[0]?.[1].agentFieldAccess[added]).toBe('onGrantValue')
    expect(cryptoMocks.buildCanonicalGrantEnvelopeV5.mock.calls[0]![0].approvedFieldIds).toContain(added)
    expect(client.updateEntry.mock.calls[0]![1].grantEnvelopes).toEqual([{ ciphertext: 'grant-envelope-v5' }])
  })
  it.each(['missing-recipient', 'missing-recipient-suite', 'field-scope', 'methods', 'call-method', 'unknown-method', 'vault-scope', 'builder-error'])(
    'fails before any mutation for invalid grant material: %s', async (scenario) => {
      let nextGrant = grant
      if (scenario === 'missing-recipient') nextGrant = { ...grant, agentPublicKey: null }
      if (scenario === 'missing-recipient-suite') nextGrant = { ...grant, agentKeySuiteId: null }
      if (scenario === 'field-scope') nextGrant = { ...grant, entryScopes: [{ ...grant.entryScopes[0]!, fieldIds: ['credential.urlDomain'] }] }
      if (scenario === 'methods') nextGrant = { ...grant, methods: 'unregistered' }
      if (scenario === 'call-method') nextGrant = { ...grant, methods: 'Inject, Call' }
      if (scenario === 'unknown-method') nextGrant = { ...grant, methods: 'Inject, Teleport' }
      if (scenario === 'vault-scope') nextGrant = { ...grant, vaultId: 'other' }
      if (scenario === 'builder-error') cryptoMocks.buildCanonicalGrantEnvelope.mockRejectedValue(new Error('invalid'))
      client.getActiveGrants.mockResolvedValue([nextGrant])
      await expect(writer.save(credential, url, target, authorized)).rejects.toThrow()
      expect(client.updateEntry).not.toHaveBeenCalled()
      expect(vaultKeyHandle.free).toHaveBeenCalledTimes(1)
      expect(discoveryKeyHandle.free).toHaveBeenCalledTimes(1)
    },
  )
  it.each(['revision', 'account', 'host', 'locked'])(
    'rejects a stale target before committing: %s', async (scenario) => {
      if (scenario === 'revision') client.getEntry.mockResolvedValue({ ...detail, currentRevision: '5' })
      if (scenario === 'account') cryptoMocks.openCurrentMemberSecret.mockResolvedValue({ ...secret, content: { ...secret.content, username: 'bob' } })
      if (scenario === 'host') cryptoMocks.openCurrentMemberSecret.mockResolvedValue({ ...secret, content: { ...secret.content, urlDomain: 'evil.example.com' } })
      if (scenario === 'locked') authorized.mockResolvedValueOnce(true).mockResolvedValue(false)
      await expect(writer.save(credential, url, target, authorized)).rejects.toThrow()
      expect(client.updateEntry).not.toHaveBeenCalled()
    },
  )
  it('does not turn a refresh failure after commit into a retryable write', async () => {
    data.refreshAfterWrite.mockRejectedValue(new Error('offline'))
    expect(await writer.save(credential, url, target, authorized)).toEqual({ action: 'updated', revision: '5', vaultId: VAULT, entryId: ENTRY })
    expect(client.updateEntry).toHaveBeenCalledTimes(1)
  })
  it.each(['create', 'update'] as const)('acknowledges committed %s and wipes keys without waiting for refresh', async (action) => {
    let finishRefresh!: () => void
    let refreshStarted!: () => void
    const started = new Promise<void>((resolve) => { refreshStarted = resolve })
    data.refreshAfterWrite.mockImplementation(() => {
      refreshStarted()
      return new Promise<void>((resolve) => { finishRefresh = resolve })
    })
    const selected: CredentialWriteTarget = action === 'update' ? target
      : { action: 'create', vaultId: VAULT, label: 'Personal', vaultLabel: 'Personal' }
    let result: { action: 'created' | 'updated'; revision: string } | undefined
    const saving = writer.save(credential, url, selected, authorized).then((value) => { result = value })
    try {
      await started
      // Flush the write's continuations while the independently controlled refresh remains pending.
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(result).toEqual(action === 'create' ? { action: 'created', revision: '1', vaultId: VAULT, entryId: ENTRY }
        : { action: 'updated', revision: '5', vaultId: VAULT, entryId: ENTRY })
      expect(vaultKeyHandle.free).toHaveBeenCalledTimes(1)
      expect(discoveryKeyHandle.free).toHaveBeenCalledTimes(1)
      expect(action === 'create' ? client.createEntry : client.updateEntry).toHaveBeenCalledTimes(1)
    } finally {
      finishRefresh()
      await saving
    }
  })

  describe('federated sign-in method', () => {
    const sealed = () => cryptoMocks.sealCanonicalCredentialEntry.mock.calls.at(-1)![1] as MemberSecretV1 & { entryType: 'credential' }
    beforeEach(() => {
      data.getMetadata.mockResolvedValue([{ vaultId: VAULT, id: ENTRY, type: 1, urlDomain: 'accounts.example.com', username: 'alice' }])
    })

    it('lists exact-host Credentials with their decrypted state even for read-only members', async () => {
      canWrite.mockResolvedValue(false)
      const targets = await writer.signInTargets(url)
      expect(targets).toMatchObject({ writable: false, vaults: [], credentials: [{ entryId: ENTRY, revision: '4',
        username: 'alice', signIn: { status: 'absent' } }] })
    })

    it('updates only the sign-in field, discoverable but never grantable, and keeps password, grants and policy', async () => {
      client.getActiveGrants.mockResolvedValue([grant])
      await writer.saveSignIn(url, { action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '4' },
        { provider: 'google', account: 'work@corp.com', entry: null }, 'Sign-in method', authorized)
      const next = sealed()
      expect(next.content.password).toBe('old-pass')
      expect(next.content.username).toBe('alice')
      const field = next.content.customFields.find((candidate) => candidate.type === 'palladin.signin.v2')!
      expect(field.value).toEqual({ provider: 'google', account: 'work@corp.com', entry: null })
      expect(next.agentFieldAccess[field.id]).toBe('discovery')
      expect(next.agentFieldAccess['credential.password']).toBe(secret.agentFieldAccess['credential.password'])
      const grantFields = cryptoMocks.buildCanonicalGrantEnvelope.mock.calls[0]![0].approvedFieldIds
      expect(grantFields).not.toContain(field.id)
      expect(client.updateEntry).toHaveBeenCalledWith('token', expect.objectContaining({ baseRevision: '4', deliveryPolicy: 'injectOnly' }))
    })

    it('capture appends a second same-provider account while preserving mixed methods and opaque fields through sealing', async () => {
      const legacy = { id: 'custom:AAAAAA11-1111-4111-8111-111111111111', label: 'Legacy', type: 'palladin.signin.v1', value: { provider: 'google', account: 'first@test', entry: null } }
      const modern = { id: 'custom:bbbbbb22-2222-4222-8222-222222222222', label: 'Private', type: 'palladin.signin.v2', value: { provider: 'google', account: 'second@test', entry: null } }
      const opaque = { id: 'custom:cccccc33-3333-4333-8333-333333333333', label: 'Future', type: 'palladin.signin.v9', value: { future: true } }
      const original = { ...secret, agentFieldAccess: { ...secret.agentFieldAccess, [legacy.id]: 'discovery' as const, [modern.id]: 'never' as const, [opaque.id]: 'never' as const }, content: { ...secret.content, customFields: [legacy, modern, opaque] } }
      cryptoMocks.openCurrentMemberSecret.mockResolvedValue(original)
      await writer.saveSignIn(url, { action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '4' }, { provider: 'google', account: 'third@test', entry: null }, 'Method', authorized)
      const next = sealed()
      expect(next.content.customFields.slice(0, 3)).toEqual(original.content.customFields)
      expect(next.content.customFields[3]).toMatchObject({ type: 'palladin.signin.v2', value: { account: 'third@test' } })
      expect(next.agentFieldAccess[legacy.id]).toBe('discovery')
      expect(next.agentFieldAccess[modern.id]).toBe('never')
      cryptoMocks.openCurrentMemberSecret.mockResolvedValue(next)
      await writer.setEntrySignIn(VAULT, ENTRY, { provider: 'github', account: 'changed' }, 'Method', authorized, modern.id)
      expect(sealed().content.customFields.filter(field => field.id !== modern.id)).toEqual(next.content.customFields.filter(field => field.id !== modern.id))
      expect(sealed().agentFieldAccess[modern.id]).toBe('never')
      expect(sealed().content.customFields[1]).toMatchObject({ id: modern.id, label: 'Private' })
      await expect(writer.setEntrySignIn(VAULT, ENTRY, null, '', authorized, opaque.id)).rejects.toThrow()
    })

    it.each([
      { password: '', another: false, allowed: false },
      { password: '', another: true, allowed: true },
      { password: 'ordinary-password', another: false, allowed: true },
    ])('checks usable sign-in state before removing a method: %j', async ({ password, another, allowed }) => {
      const id = 'custom:AAAAAA11-1111-4111-8111-111111111111'
      const first = { id, label: 'My personal sign-in', type: 'palladin.signin.v2', value: { provider: 'google', account: 'first@test', entry: null } }
      const second = { id: 'custom:bbbbbb22-2222-4222-8222-222222222222', label: 'Other', type: 'palladin.signin.v1', value: { provider: 'google', account: 'second@test', entry: null } }
      const fields = another ? [first, second] : [first]
      const original = { ...secret, agentFieldAccess: { ...secret.agentFieldAccess, ...Object.fromEntries(fields.map(field => [field.id, 'never' as const])) }, content: { ...secret.content, password, customFields: fields } }
      cryptoMocks.openCurrentMemberSecret.mockResolvedValue(original)
      const removing = writer.setEntrySignIn(VAULT, ENTRY, null, '', authorized, id)
      if (!allowed) {
        await expect(removing).rejects.toThrow()
        expect(client.updateEntry).not.toHaveBeenCalled()
        expect(cryptoMocks.sealCanonicalCredentialEntry).not.toHaveBeenCalled()
        expect(original.content.customFields).toEqual([first])
      } else {
        await expect(removing).resolves.toMatchObject({ revision: '5' })
        expect(sealed().content.customFields).toEqual(another ? [second] : [])
        expect(sealed().content.password).toBe(password)
      }
    })

    it.each([undefined, 'Work GitHub'])('creates a password-less record with the chosen name: %s', async entryName => {
      const result = await writer.saveSignIn(url, { action: 'create', vaultId: VAULT },
        { provider: 'apple', account: null, entry: null }, 'Metoda logowania', authorized, entryName)
      expect(result.action).toBe('created')
      const next = sealed()
      expect(next.memberLabel).toBe(entryName ?? 'accounts.example.com')
      expect(next.content).toMatchObject({ username: '', password: '', urlDomain: 'accounts.example.com', url: 'https://accounts.example.com' })
      expect(next.content.customFields).toEqual([expect.objectContaining({ label: 'Metoda logowania',
        type: 'palladin.signin.v2', value: { provider: 'apple', account: null, entry: null } })])
    })

    it('rejects a stale revision, another host and a revoked authorization before writing', async () => {
      await expect(writer.saveSignIn(url, { action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '3' },
        { provider: 'google', account: null, entry: null }, 'Sign-in method', authorized)).rejects.toThrow()
      await expect(writer.saveSignIn('https://evil.example.net/', { action: 'update', vaultId: VAULT, entryId: ENTRY, revision: '4' },
        { provider: 'google', account: null, entry: null }, 'Sign-in method', authorized)).rejects.toThrow()
      authorized.mockResolvedValue(false)
      await expect(writer.saveSignIn(url, { action: 'create', vaultId: VAULT },
        { provider: 'google', account: null, entry: null }, 'Sign-in method', authorized)).rejects.toThrow()
      await expect(writer.saveSignIn('http://accounts.example.com/', { action: 'create', vaultId: VAULT },
        { provider: 'google', account: null, entry: null }, 'Sign-in method', async () => true)).rejects.toThrow()
      expect(client.updateEntry).not.toHaveBeenCalled()
      expect(client.createEntry).not.toHaveBeenCalled()
    })

    it('popup edits keep the provider Entry reference only for an unchanged provider and account', async () => {
      const providerEntry = { vaultId: '77777777-7777-4777-8777-777777777777', entryId: '88888888-8888-4888-8888-888888888888' }
      const bound = { ...secret, agentFieldAccess: { ...secret.agentFieldAccess, 'custom:99999999-9999-4999-8999-999999999999': 'discovery' as const },
        content: { ...secret.content, customFields: [{ id: 'custom:99999999-9999-4999-8999-999999999999', label: 'Sign-in method',
          type: 'palladin.signin.v1', value: { provider: 'google', account: 'Work@Corp.com', entry: providerEntry } }] } }
      cryptoMocks.openCurrentMemberSecret.mockResolvedValue(bound)
      await writer.setEntrySignIn(VAULT, ENTRY, { provider: 'google', account: 'work@corp.com' }, 'Sign-in method', authorized, 'custom:99999999-9999-4999-8999-999999999999')
      let field = sealed().content.customFields.find((candidate) => candidate.type === 'palladin.signin.v2')!
      expect(field.value).toMatchObject({ entry: providerEntry })
      expect(sealed().agentFieldAccess[field.id]).toBe('discovery')
      await writer.setEntrySignIn(VAULT, ENTRY, { provider: 'google', account: 'other@corp.com' }, 'Sign-in method', authorized, 'custom:99999999-9999-4999-8999-999999999999')
      field = sealed().content.customFields.find((candidate) => candidate.type === 'palladin.signin.v2')!
      expect(field.value).toMatchObject({ account: 'other@corp.com', entry: null })
    })

    it('removes the binding from the popup without touching other fields', async () => {
      const bound = { ...secret, agentFieldAccess: { ...secret.agentFieldAccess, 'custom:99999999-9999-4999-8999-999999999999': 'never' as const },
        content: { ...secret.content, customFields: [{ id: 'custom:99999999-9999-4999-8999-999999999999', label: 'Sign-in method',
          type: 'palladin.signin.v1', value: { provider: 'google', account: 'a@b.c', entry: null } }] } }
      cryptoMocks.openCurrentMemberSecret.mockResolvedValue(bound)
      await writer.setEntrySignIn(VAULT, ENTRY, null, '', authorized, 'custom:99999999-9999-4999-8999-999999999999')
      expect(sealed().content.customFields).toEqual([])
      expect(Object.keys(sealed().agentFieldAccess)).not.toContain('custom:99999999-9999-4999-8999-999999999999')
      expect(sealed().content.password).toBe('old-pass')
    })
  })

  describe('Vault key epoch floor', () => {
    const create: CredentialWriteTarget = { action: 'create', vaultId: VAULT, label: 'Personal', vaultLabel: 'Personal' }
    const registration = { kind: 'registration' as const, username: 'alice', password: 'captured', previousPassword: null }
    const projection = (epoch: number) => ({ id: VAULT, organizationId: ORG, isDefault: true,
      currentKeyEpoch: { vaultKeyVersion: epoch, vdkVersion: epoch, manifestSigningKeyVersion: 2 },
      memberKeyGeneration: epoch, discoveryKey: {}, vaultPrivateKeys: [] })
    const sealedEpochs = () => cryptoMocks.sealCanonicalCredentialEntry.mock.calls
      .map(([coordinates]) => coordinates.vaultKeyVersion)

    it.each(['create', 'update'] as const)('rejects a replayed older epoch before opening its key or sealing on %s', async (action) => {
      const selected = action === 'create' ? create : target
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.save(credential, url, selected, authorized)
      client.getVault.mockResolvedValueOnce(projection(1))

      await expect(writer.save(credential, url, selected, authorized)).rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(cryptoMocks.openMemberVaultProjection).toHaveBeenCalledTimes(1)
      expect(sealedEpochs()).toEqual([2])
      expect(action === 'create' ? client.createEntry : client.updateEntry).toHaveBeenCalledTimes(1)
    })
    it('rejects a replayed older member key generation at the same Vault key version', async () => {
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.save(registration, url, create, authorized)
      client.getVault.mockResolvedValueOnce({ ...projection(2), memberKeyGeneration: 1 })

      await expect(writer.save(registration, url, create, authorized)).rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(client.createEntry).toHaveBeenCalledTimes(1)
    })
    it('raises the floor from a Vault opened while preparing capture choices', async () => {
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.choices(registration, url)
      client.getVault.mockResolvedValueOnce(projection(1))

      await expect(writer.save(registration, url, create, authorized)).rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(client.createEntry).not.toHaveBeenCalled()
    })
    it('accepts a rising epoch and does not raise the floor from a projection that failed to open', async () => {
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.save(registration, url, create, authorized)
      client.getVault.mockResolvedValueOnce(projection(4))
      cryptoMocks.openMemberVaultProjection.mockRejectedValueOnce(new Error('wrapper'))
      await expect(writer.save(registration, url, create, authorized)).rejects.toThrow('wrapper')
      client.getVault.mockResolvedValueOnce(projection(3))

      await writer.save(registration, url, create, authorized)
      expect(sealedEpochs()).toEqual([2, 3])
    })
    it('rejects a replayed older epoch on a popup sign-in method edit', async () => {
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.save(credential, url, target, authorized)
      client.getVault.mockResolvedValueOnce(projection(1))

      await expect(writer.setEntrySignIn(VAULT, ENTRY, { provider: 'google', account: null }, 'Sign-in method', authorized))
        .rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(sealedEpochs()).toEqual([2])
      expect(client.updateEntry).toHaveBeenCalledTimes(1)
    })
    it('raises the floor from Vaults opened while preparing sign-in targets', async () => {
      data.getMetadata.mockResolvedValue([])
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.signInTargets(url)
      client.getVault.mockResolvedValueOnce(projection(1))

      await expect(writer.saveSignIn(url, { action: 'create', vaultId: VAULT },
        { provider: 'google', account: null, entry: null }, 'Sign-in method', authorized))
        .rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(client.createEntry).not.toHaveBeenCalled()
    })
    it('rejects a replayed older epoch before sealing a new sign-in record', async () => {
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.save(registration, url, create, authorized)
      client.getVault.mockResolvedValueOnce(projection(1))

      await expect(writer.saveSignIn(url, { action: 'create', vaultId: VAULT },
        { provider: 'google', account: null, entry: null }, 'Sign-in method', authorized))
        .rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(cryptoMocks.openMemberVaultProjection).toHaveBeenCalledTimes(1)
      expect(sealedEpochs()).toEqual([2])
      expect(client.createEntry).toHaveBeenCalledTimes(1)
    })
    it('resets the floor on lock', async () => {
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.save(registration, url, create, authorized)
      keyEpochFloor.clear()
      client.getVault.mockResolvedValueOnce(projection(1))

      await writer.save(registration, url, create, authorized)
      expect(sealedEpochs()).toEqual([2, 1])
    })
    it('does not seed the next session from an open that finished after lock', async () => {
      let finishOpen!: () => void
      cryptoMocks.openMemberVaultProjection.mockImplementationOnce(() => new Promise((resolve) => {
        finishOpen = () => resolve({ vaultKey: { free: vi.fn() }, metadata: { name: 'Personal' } })
      }))
      client.getVault.mockResolvedValueOnce(projection(2))
      const pending = writer.save(registration, url, create, authorized)
      await vi.waitFor(() => expect(finishOpen).toBeDefined())
      keyEpochFloor.clear()
      finishOpen()
      await pending
      client.getVault.mockResolvedValueOnce(projection(1))

      await writer.save(registration, url, create, authorized)
      expect(sealedEpochs()).toEqual([2, 1])
    })
    it.each([
      ['create', 'before sealing', () => client.issueEntryCreationChallenge],
      ['create', 'before submitting', () => cryptoMocks.sealCanonicalCredentialEntry],
      ['update', 'before sealing', () => client.getEntry],
      ['update', 'before submitting', () => client.getActiveGrants],
    ] as const)('rejects a %s when a concurrent operation raises the floor %s', async (action, _boundary, step) => {
      const selected = action === 'create' ? create : target
      client.getVault.mockResolvedValueOnce(projection(1))
      const original = step().getMockImplementation()
      step().mockImplementationOnce(async (...args: unknown[]) => {
        await keyEpochFloor.observe(USER, projection(2), async () => undefined)
        return (original as (...values: unknown[]) => unknown)(...args)
      })

      await expect(writer.save(credential, url, selected, authorized)).rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(client.createEntry).not.toHaveBeenCalled()
      expect(client.updateEntry).not.toHaveBeenCalled()
    })
    it.each(['create', 'update'] as const)('rechecks the floor before retrying a %s after token refresh', async (action) => {
      const selected = action === 'create' ? create : target
      const submit = action === 'create' ? client.createEntry : client.updateEntry
      submit.mockRejectedValueOnce(new VaultClientError('unauthorized', 'expired'))
      client.getVault.mockResolvedValueOnce(projection(1))
      writer = new Protocol2CredentialWriter({ client, data, canWrite, keyEpochFloor,
        session: { getUserId: async () => USER, getMemberKey: () => memberKey, getAccessToken: async () => 'token',
          refreshAccessToken: async () => { await keyEpochFloor.observe(USER, projection(2), async () => undefined); return 'refreshed' } },
      } as unknown as CredentialWriterDeps)

      await expect(writer.save(credential, url, selected, authorized)).rejects.toMatchObject({ code: 'decrypt-failed' })
      expect(submit).toHaveBeenCalledOnce()
    })
    it('keeps floors separate per Vault and per account', async () => {
      client.getVault.mockResolvedValueOnce(projection(2))
      await writer.save(registration, url, create, authorized)
      const other = '88888888-8888-4888-8888-888888888888'
      client.getVault.mockResolvedValueOnce({ ...projection(1), id: other })
      await writer.save(registration, url, { ...create, vaultId: other }, authorized)
      writer = new Protocol2CredentialWriter({ client, data, canWrite, keyEpochFloor,
        session: { getUserId: async () => '99999999-9999-4999-8999-999999999999', getMemberKey: () => memberKey,
          getAccessToken: async () => 'token', refreshAccessToken: async () => 'refreshed' },
      } as unknown as CredentialWriterDeps)
      client.getVault.mockResolvedValueOnce(projection(1))

      await writer.save(registration, url, create, authorized)
      expect(sealedEpochs()).toEqual([2, 1, 1])
    })
  })
})
