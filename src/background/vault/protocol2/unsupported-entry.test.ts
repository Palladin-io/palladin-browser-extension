import { createHash, randomBytes } from 'node:crypto'
import { sealEntryPlaintexts, sealXWingPackageWithRandomness } from '@palladin/crypto-testing'
import {
  computeRecipientFingerprint, createPasskey, encodeBase64Url, encodeKeyWrapperContext, generateRecipientKeyPairHandle, KEY_WRAPPER_PURPOSE,
  openCurrentMemberSecret, openKeyHandle, openMemberIndex, RECIPIENT_KEY_KIND, type KeyWrapperDescriptor, type SecretKeyHandle,
} from '@palladin/crypto'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { WorkspaceCommand } from '@shared/workspace/commands'
import type { SessionStatus } from '../../session/types'
import { OneClickRuns } from '../../signin/one-click'
import { EntryActions } from '../../workspace/entry-actions'
import type { WorkspaceOperation } from '../../workspace/service'
import { dispatchVaultCommand, fillInlineSelectedEntry, type VaultCommandDeps } from '../commands'
import { handleInlineAutofillContentMessage } from '../inline-runtime'
import type { MemberSyncCache } from './cache'
import { Protocol2MutationConflictError, type Protocol2VaultClient } from './client'
import { Protocol2CredentialWriter } from './credential-writer'
import { VaultKeyEpochFloor } from './key-epoch-floor'
import { Protocol2VaultDataService } from './service'

// Entries are sealed and opened by the real core; only the Vault projection around them is replaced.
const projection = vi.hoisted(() => ({ open: vi.fn(), openDiscoveryKey: vi.fn() }))
vi.mock('@shared/crypto/member-key', () => ({ openMemberVaultProjection: projection.open }))
vi.mock('./vault-keys', () => ({ openVaultDiscoveryKey: projection.openDiscoveryKey }))

const USER = '11111111-1111-4111-8111-111111111111'
const VAULT = '22222222-2222-4222-8222-222222222222'
const FUTURE = '33333333-3333-4333-8333-333333333333'
const LOGIN = '44444444-4444-4444-8444-444444444444'
const PASSKEY = '77777777-7777-4777-8777-777777777777'
const GRANT = '55555555-5555-4555-8555-555555555555'
const AGENT = '66666666-6666-4666-8666-666666666666'
const PAGE = 'https://accounts.example.com/login'
const PASSWORD = 'synthetic-password'

const rawVaultKey = new Uint8Array(randomBytes(32))
/** The floor store of the cache; it outlives one service, as across a worker restart. */
const floors = new Map<string, string>()
let openVaultKey: () => Promise<SecretKeyHandle>
let openDiscoveryKey: () => Promise<SecretKeyHandle>

beforeAll(async () => {
  const pair = await generateRecipientKeyPairHandle()
  const opener = (descriptor: KeyWrapperDescriptor, rawKey: Uint8Array, kind: Parameters<typeof openKeyHandle>[3]) => {
    const contextHash = new Uint8Array(createHash('sha256').update('PLDNX2CTX').update(encodeKeyWrapperContext(descriptor)).digest())
    const sealed = encodeBase64Url(sealXWingPackageWithRandomness(rawKey, pair.publicKey, contextHash, new Uint8Array(randomBytes(64))))
    return () => openKeyHandle(descriptor, sealed,
      { keySuiteId: pair.keySuiteId, keyKind: descriptor.recipientKeyKind, keyVersion: 1, publicKey: pair.publicKey, privateKey: pair.privateKey }, kind)
  }
  const descriptor = (purpose: number, recipientKeyKind: number) => ({
    protocolVersion: 2, wrapperSuiteId: pair.keySuiteId, purpose, resourceRevision: '1', wrappedKeyVersion: 1, recipientKeyKind, recipientKeyVersion: 1,
    recipientFingerprint: encodeBase64Url(computeRecipientFingerprint(pair.keySuiteId, recipientKeyKind, pair.publicKey)),
  })
  openVaultKey = opener({ ...descriptor(KEY_WRAPPER_PURPOSE.memberVaultKey, RECIPIENT_KEY_KIND.memberEncryption),
    scope: { organizationId: USER, vaultId: VAULT, memberId: USER }, memberKeyGeneration: 1 }, rawVaultKey, 'vault-key')
  openDiscoveryKey = opener({ ...descriptor(KEY_WRAPPER_PURPOSE.agentVaultDiscoveryKey, RECIPIENT_KEY_KIND.agentEncryption),
    scope: { organizationId: USER, vaultId: VAULT, agentId: AGENT } }, new Uint8Array(randomBytes(32)), 'vault-discovery-key')
})

const index = (entryType: string, memberLabel: string) => ({
  schema: 'palladin.member-index.v1', entryType, memberLabel, description: null, icon: null, color: null,
  username: 'ada@example.com', urlDomain: 'accounts.example.com', customIndex: [],
})
const futureSecret = { schema: 'palladin.member-secret.v1', entryType: 'futureType', memberLabel: 'Future', content: { private: PASSWORD } }
const mcpSecret = {
  schema: 'palladin.member-secret.v1', entryType: 'mcp', memberLabel: 'Future server', agentLabel: null, discoverable: false, description: null, icon: null, color: null,
  agentFieldAccess: Object.fromEntries(['memberLabel', 'agentLabel', 'description', 'icon', 'color', 'entryType', 'mcp.host', 'mcp.authKind',
    'mcp.catalogKey', 'mcp.connection', 'notes'].map(field => [field, 'never'])),
  content: {
    server: { url: 'https://accounts.example.com/mcp', host: 'accounts.example.com' },
    auth: { kind: 'header', headerName: 'Authorization', prefix: 'Bearer ', keyEntryId: LOGIN }, extraHeaders: [],
    stateKey: { version: 1, value: 'A'.repeat(43) }, catalogKey: { value: 'A'.repeat(42) + 'E' }, policyKey: { value: 'A'.repeat(42) + 'I' },
    signInEntryId: null, notes: null, customFields: [],
  },
}
const keySecret = {
  schema: 'palladin.member-secret.v1', entryType: 'key', memberLabel: 'Key', agentLabel: null, discoverable: false, description: null, icon: null, color: null,
  agentFieldAccess: Object.fromEntries(['memberLabel', 'agentLabel', 'description', 'icon', 'color', 'entryType', 'key.value', 'notes'].map(field => [field, 'never'])),
  content: { value: 'synthetic-key', notes: null, customFields: [] },
}
const loginSecret = {
  schema: 'palladin.member-secret.v1', entryType: 'credential', memberLabel: 'Login', agentLabel: null, discoverable: false,
  description: null, icon: null, color: null,
  agentFieldAccess: Object.fromEntries(['memberLabel', 'agentLabel', 'description', 'icon', 'color', 'entryType', 'credential.username',
    'credential.password', 'credential.url', 'credential.urlDomain', 'credential.totp', 'notes'].map(field => [field, 'never'])),
  content: { username: 'ada@example.com', password: PASSWORD, url: PAGE, urlDomain: 'accounts.example.com', totp: null, notes: null, customFields: [] },
}

function sealedHead(entryId: string, memberIndex: Record<string, unknown>, memberSecret: Record<string, unknown>) {
  return {
    kind: 'head', entryId, state: 'active', updatedAt: '2026-12-16T12:00:00Z', currentRevision: '1', memberIndexRevision: '1', currentKeyVersion: 1,
    ...sealEntryPlaintexts({ organizationId: USER, vaultId: VAULT, entryId, revision: '1', vaultKeyVersion: 1, vdkVersion: 1, memberKeyGeneration: 1 },
      { memberIndex, memberSecret }, rawVaultKey),
  }
}

const loginHead = () => sealedHead(LOGIN, index('credential', 'Login'), loginSecret)
const futureHead = () => sealedHead(FUTURE, index('futureType', 'Future'), futureSecret)
const mcpHead = (secret: Record<string, unknown> = mcpSecret) => sealedHead(FUTURE, { ...index('mcp', 'Future server'), username: null }, secret)

function setup(items = [futureHead(), loginHead()]) {
  const memberVaultKey = { wrappedVaultKey: { descriptor: {
    scope: { organizationId: USER, vaultId: VAULT, memberId: USER }, memberKeyGeneration: 1, wrappedKeyVersion: 1, recipientKeyVersion: 1, recipientFingerprint: 'fingerprint',
  } } }
  const accessContext = {
    contextVersion: 1, principalId: USER, organizationId: USER, organizationMembershipGeneration: '1', vaultId: VAULT, memberId: USER,
    memberKeyGeneration: 1, vaultKeyVersion: 1, memberRecipientKeyVersion: 1, memberRecipientKeyFingerprint: 'fingerprint',
    offlinePolicy: '24h', offlinePolicyVersion: 1, issuedAt: '1970-01-01T00:00:00.000Z', notAfter: '1970-01-02T00:00:00.000Z',
  }
  const vault = {
    id: VAULT, organizationId: USER, isDefault: true, metadataRevision: '1', memberSequence: '1', memberKeyGeneration: 1,
    currentKeyEpoch: { vaultKeyVersion: 1, vdkVersion: 1, agentMessageKeyVersion: 1 }, vaultPrivateKeys: [], memberVaultKey,
    memberVaultMetadata: { descriptor: { resourceRevision: '1', scope: { organizationId: USER } } },
  }
  const active = { namespace: 'active', appliedThroughSequence: '1', vault, accessContext, memberVaultKey, maxObservedWallTime: 0 }
  const client = {
    listVaults: vi.fn(async () => [vault]),
    getVault: vi.fn(async () => vault),
    delta: vi.fn(async () => ({ deltaUpperBound: '1', appliedThroughSequence: '1', accessContext, memberVaultKey, items: [], continuationCursor: null })),
    snapshot: vi.fn(async () => ({ snapshotBaseSequence: '1', accessContext, memberVaultKey, items, nextCursor: null })),
    getEntry: vi.fn(async (_token: string, vaultId: string, id: string) => ({
      ...items.find(item => item.entryId === id)!, id, vaultId, organizationId: USER, agentDiscoveryRevisionHighWatermark: '0', deliveryPolicy: 'standard',
    })),
    updateEntry: vi.fn(), createEntry: vi.fn(), getActiveGrants: vi.fn(async () => []),
    deleteEntry: vi.fn<Protocol2VaultClient['deleteEntry']>(async () => undefined),
  }
  const cache = {
    getActiveState: async () => active,
    listActiveStates: async () => [active],
    readActiveItemPage: async () => ({ active, items, nextEntryId: null }),
    readActiveEntry: async (_user: string, _vault: string, entryId: string) => ({ active, item: items.find(item => item.entryId === entryId)! }),
    applyActiveDeltaPage: async () => undefined, beginSnapshot: async () => undefined, applySnapshotPage: async () => undefined,
    applyPendingDeltaPage: async () => undefined, completeSnapshot: async () => undefined, removeMissingVaults: async () => undefined,
    removeVault: vi.fn(async () => undefined),
    readRevisionFloors: async () => new Map(floors),
    raiseRevisionFloors: async (_user: string, revisions: { vaultId: string; entryId: string; revision: string }[]) => {
      for (const { vaultId, entryId, revision } of revisions) floors.set(`${vaultId}:${entryId}`, revision)
    },
  }
  const memberKey = { memberKeyVersion: 1, privateKey: {} as SecretKeyHandle }
  const session = {
    getAccessToken: async () => 'token', refreshAccessToken: async () => null, getUserId: async () => USER, getMemberKey: () => memberKey,
  }
  const shared = { client: client as unknown as Protocol2VaultClient, session, keyEpochFloor: new VaultKeyEpochFloor() }
  const data = new Protocol2VaultDataService({ ...shared, cache: cache as unknown as MemberSyncCache, now: () => 0, monotonicNow: () => 0 })
  const writer = new Protocol2CredentialWriter({ ...shared, data, canWrite: async () => true })
  return { client, cache, data, writer, shared }
}

beforeEach(() => {
  projection.open.mockImplementation(async () => ({ vaultKey: await openVaultKey(), metadata: { name: 'Personal' } }))
  projection.openDiscoveryKey.mockReturnValue({ free: () => undefined })
})

describe('an Entry of a type added after this release', () => {
  it('is listed as unsupported without its sign-in identity while the rest of the Vault syncs', async () => {
    const { data, client, cache } = setup()
    const expected = [
      { id: FUTURE, vaultId: VAULT, vaultName: 'Personal', name: 'Future', type: -1, updatedAt: '2026-12-16T12:00:00Z' },
      expect.objectContaining({ id: LOGIN, type: 1, username: 'ada@example.com', urlDomain: 'accounts.example.com' }),
    ]
    await expect(data.refresh()).resolves.toEqual(expected)
    await expect(data.repair()).resolves.toEqual(expected)
    expect(client.snapshot).not.toHaveBeenCalled()
    expect(cache.removeVault).not.toHaveBeenCalled()
  })

  it.each(['memberIndex', 'entryKey'] as const)('is still rejected when its %s does not authenticate', async (part) => {
    const head = sealedHead(FUTURE, index('futureType', 'Future'), futureSecret)
    const other = sealedHead(LOGIN, index('futureType', 'Other'), futureSecret)
    const { data, cache } = setup([{ ...head, [part]: { ...head[part], encodedSuitePayload: other[part].encodedSuitePayload } }])
    await expect(data.refresh()).rejects.toMatchObject({ code: 'decrypt-failed' })
    expect(cache.removeVault).toHaveBeenCalledWith(USER, VAULT)
  })

  it('moves to Recently Deleted with its unknown content still sealed', async () => {
    const { data, client } = setup()
    await data.deleteEntry(VAULT, FUTURE)
    expect(client.deleteEntry).toHaveBeenCalledOnce()
    const sent = client.deleteEntry.mock.calls[0]![1]
    expect(sent).toMatchObject({ vaultId: VAULT, entryId: FUTURE, baseRevision: '1', memberSecret: { descriptor: { resourceRevision: '2', binding: { operation: 5 } } } })
    const key = await openVaultKey()
    const expected = { organizationId: USER, vaultId: VAULT, entryId: FUTURE, revision: '2' }
    await expect(openMemberIndex(sent.newEntryKey, sent.memberIndex, key, expected)).resolves.toMatchObject({ entryType: 'unsupported', memberLabel: 'Future' })
    await expect(openCurrentMemberSecret(sent.newEntryKey, sent.memberSecret, key, expected)).rejects.toThrow()
  })
})

describe.each([
  ['an Entry of a type added after this release', futureHead],
  ['an MCP server on the host of a login page', mcpHead],
] as const)('%s', (_name, closedHead) => {
  it('is refused by every reveal without purging the Vault other Entries are read from', async () => {
    const { data, cache } = setup([closedHead(), loginHead()])
    const deps = { data, clipboard: { available: true, arm: vi.fn() } } as unknown as VaultCommandDeps
    const scope = { vaultId: VAULT, entryId: FUTURE }
    for (const command of [
      ...(['username', 'password', 'value', 'totp'] as const).map(field => ({ type: 'vault/reveal' as const, field, ...scope })),
      { type: 'vault/credential-username' as const, ...scope }, { type: 'vault/totp' as const, ...scope },
    ]) await expect(dispatchVaultCommand(deps, command)).resolves.toMatchObject({ ok: false, code: 'unsupported-type' })
    await expect(data.revealCurrentEntry(VAULT, FUTURE)).rejects.toMatchObject({ code: 'unsupported-type' })
    expect(deps.clipboard.arm).not.toHaveBeenCalled()
    expect(cache.removeVault).not.toHaveBeenCalled()
    await expect(data.revealEntry(VAULT, LOGIN)).resolves.toMatchObject({ content: { password: PASSWORD } })
  })

  it('never fills, signs in or appears among suggestions on its own site', async () => {
    const { data } = setup([closedHead(), loginHead()])
    const documentId = 'a'.repeat(32)
    const tab = { id: 7, url: PAGE, documentId, browserDocumentId: 'browser-document' }
    const sendFill = vi.fn(async () => ({ status: 'filled' as const }))
    const deps = { data, sendFill, getActiveTab: async () => tab, openLoginTab: vi.fn(), captureFillSession: () => () => undefined } as unknown as VaultCommandDeps
    const blocked = { status: 'blocked', reason: 'not-fillable' }
    for (const type of ['vault/fill', 'vault/login'] as const) {
      await expect(dispatchVaultCommand(deps, { type, vaultId: VAULT, entryId: FUTURE })).resolves.toEqual({ ok: true, fill: blocked })
    }
    for (const purpose of [undefined, 'totp'] as const) {
      for (const scope of ['exact', 'related'] as const) {
        await expect(fillInlineSelectedEntry(deps, tab, VAULT, FUTURE, scope, 'target', 'manual', purpose)).resolves.toEqual(blocked)
      }
    }
    expect(sendFill).not.toHaveBeenCalled()

    await expect(dispatchVaultCommand(deps, { type: 'vault/list' })).resolves.toMatchObject({
      list: { forSite: [{ id: LOGIN }], all: [{ id: FUTURE }, { id: LOGIN }] },
    })
    const suggestions = await handleInlineAutofillContentMessage({
      getStatus: async () => 'unlocked' as SessionStatus, getMetadata: () => data.getMetadata(), fill: vi.fn(),
    }, { channel: 'palladin.inline-autofill.v1', type: 'inline/list', documentId },
    { id: 'extension', frameId: 0, documentId: 'browser-document', url: PAGE, tab: { id: 7, url: PAGE } } as chrome.runtime.MessageSender, 'extension')
    expect(suggestions).toMatchObject({ status: 'ready', entries: [{ entryId: LOGIN }] })

    const runs = new OneClickRuns({ now: () => 0, newId: () => 'run', getStatus: async () => 'unlocked', getMetadata: () => data.getMetadata(),
      reportMissingPrompt: vi.fn(), lastSessionNotice: async () => null, rememberSessionNotice: async () => undefined,
      addresses: { clearTab: () => undefined } as never, filledEntry: () => null, openAddress: async () => false })
    const start = (entryId: string) => runs.dispatch({ type: 'start', vaultId: VAULT, entryId } as Parameters<typeof runs.dispatch>[0], tab)
    await expect(start(FUTURE)).resolves.toEqual({ status: 'idle' })
    await expect(start(LOGIN)).resolves.toMatchObject({ status: 'run' })
  })

  it('is never offered or accepted as a capture target', async () => {
    const { data, writer, client } = setup([closedHead(), loginHead()])
    const captured = { kind: 'login', username: 'ada@example.com', password: 'changed', previousPassword: null } as Parameters<typeof writer.choices>[0]
    const choices = await writer.choices(captured, PAGE)
    expect(choices.targets.map(target => target.action === 'update' ? target.entryId : null)).toEqual([LOGIN])
    expect((await writer.totpChoices(PAGE)).flatMap(target => target.action === 'update' ? [target.entryId] : [])).toEqual([LOGIN])
    await expect(writer.totpChoices(PAGE, { vaultId: VAULT, id: FUTURE } as Parameters<typeof writer.totpChoices>[1])).resolves.toEqual([])
    expect((await writer.signInTargets(PAGE)).credentials.map(target => target.entryId)).toEqual([LOGIN])
    const forged = { ...choices.targets[0]!, entryId: FUTURE } as typeof choices.targets[0]
    await expect(writer.save(captured, PAGE, forged, async () => true)).rejects.toThrow()
    await expect(writer.setEntrySignIn(VAULT, FUTURE, { provider: 'google', account: null }, 'Sign-in', async () => true)).rejects.toThrow()
    expect(client.updateEntry).not.toHaveBeenCalled()
    expect(client.createEntry).not.toHaveBeenCalled()
    await expect(data.getMetadata()).resolves.toHaveLength(2)
  })

  it('cannot be read, shared or granted to an Agent through workspace commands', async () => {
    const { data, shared } = setup([closedHead(), loginHead()])
    const actions = new EntryActions({ ...shared, data, webUrl: () => 'https://web.example.test' })
    const request = vi.fn<WorkspaceOperation['request']>(async () => ({ id: GRANT, vaultId: VAULT, entryId: FUTURE, agentId: AGENT, type: 'granular', methods: 'Inject' }))
    const operation = { signal: new AbortController().signal, assertCurrent: () => undefined, request }
    const scope = { vaultId: VAULT, entryId: FUTURE }
    const commands = [
      { type: 'workspace/detail', ...scope },
      { type: 'workspace/field', ...scope, fieldId: 'credential.password' },
      { type: 'workspace/create-share', ...scope, operationId: GRANT, hours: 24, maximumReceipts: null, recipientEmail: null,
        protection: 'none', protectionSecret: null, notifyOnFirstReceipt: false },
      { type: 'workspace/review-grant', vaultId: VAULT, grantId: GRANT },
      { type: 'workspace/approve-grant', ...scope, grantId: GRANT, revision: '1', methods: 4, fields: ['credential.password'],
        selection: 'all', policy: { kind: 'lifetime' } },
    ] as WorkspaceCommand[]
    for (const command of commands) await expect(actions.handle(command, operation)).rejects.toThrow()
    expect(request.mock.calls.filter(([, method]) => method !== 'GET')).toEqual([])
  })
})

describe('an MCP server', () => {
  it('is listed with its host kept apart from the sites of login Entries', async () => {
    const { data } = setup([mcpHead(), loginHead()])
    await expect(data.refresh()).resolves.toEqual([
      { id: FUTURE, vaultId: VAULT, vaultName: 'Personal', name: 'Future server', type: 5, host: 'accounts.example.com', updatedAt: '2026-12-16T12:00:00Z' },
      expect.objectContaining({ id: LOGIN, type: 1 }),
    ])
  })

  it('opens only through its own path, in the organization of the authenticated Vault', async () => {
    const { data, cache } = setup([mcpHead(), loginHead()])
    await expect(data.revealMcpServer(VAULT, FUTURE)).resolves.toMatchObject({ organizationId: USER, secret: { entryType: 'mcp', content: mcpSecret.content } })
    await expect(data.revealMcpServer(VAULT, LOGIN)).rejects.toMatchObject({ code: 'unsupported-type' })
    expect(cache.removeVault).not.toHaveBeenCalled()
  })

  it('keeps the Vault readable when its own content is damaged', async () => {
    const { data, cache } = setup([mcpHead({ ...mcpSecret, content: { server: null } }), loginHead()])
    await expect(data.revealMcpServer(VAULT, FUTURE)).rejects.toMatchObject({ code: 'decrypt-failed' })
    expect(cache.removeVault).not.toHaveBeenCalled()
    await expect(data.getMetadata()).resolves.toHaveLength(2)
    await expect(data.revealEntry(VAULT, LOGIN)).resolves.toMatchObject({ content: { password: PASSWORD } })
  })

  it('moves to Recently Deleted with the keys that open its tools and sign-in', async () => {
    projection.openDiscoveryKey.mockReturnValueOnce(await openDiscoveryKey())
    const { data, client } = setup([mcpHead(), loginHead()])
    await data.deleteEntry(VAULT, FUTURE)
    const sent = client.deleteEntry.mock.calls[0]![1]
    expect(sent).toMatchObject({ vaultId: VAULT, entryId: FUTURE, baseRevision: '1', memberSecret: { descriptor: { resourceRevision: '2', binding: { operation: 5 } } } })
    await expect(openCurrentMemberSecret(sent.newEntryKey, sent.memberSecret, await openVaultKey(), { organizationId: USER, vaultId: VAULT, entryId: FUTURE, revision: '2' }))
      .resolves.toMatchObject({ entryType: 'mcp', content: mcpSecret.content })
  })

  it('gets no next revision from any writer when its keys change outside one state key rotation', async () => {
    const { writer, client } = setup([mcpHead(), loginHead()])
    const [vault, detail] = [await client.getVault(), await client.getEntry('token', VAULT, FUTURE)]
    const update = async (content: typeof mcpSecret.content) => writer.prepareEntryUpdate(vault as never, detail as never, mcpSecret as never,
      { ...mcpSecret, content } as never, await openVaultKey(), await openDiscoveryKey(), () => undefined)
    await expect(update({ ...mcpSecret.content, catalogKey: { value: 'B'.repeat(42) + 'E' } })).rejects.toThrow()
    expect(client.getActiveGrants).not.toHaveBeenCalled()
    await expect(update({ ...mcpSecret.content, notes: 'kept keys' } as never)).resolves.toBeDefined()
  })

  it.each([
    ['MCP server', mcpHead],
    ['Key', () => sealedHead(FUTURE, { ...index('key', 'Key'), username: null, urlDomain: null }, keySecret)],
  ])('%s is not moved to Recently Deleted from a revision other than the verified one', async (_type, head) => {
    floors.set(`${VAULT}:${FUTURE}`, '2')
    const { data, client } = setup([head(), loginHead()])
    const repair = vi.spyOn(data, 'repair')
    await expect(data.deleteEntry(VAULT, FUTURE)).rejects.toBeInstanceOf(Protocol2MutationConflictError)
    expect(client.deleteEntry).not.toHaveBeenCalled()
    expect(repair).toHaveBeenCalledOnce()
    floors.clear()
  })
})

describe('the highest revision seen on this device', () => {
  beforeEach(() => floors.clear())

  it('comes from what was opened, and from own saves', async () => {
    const { data } = setup()
    await data.refresh()
    expect(floors.get(`${VAULT}:${LOGIN}`)).toBe('1')
    await expect(data.localEntryRevision(VAULT, LOGIN)).resolves.toBe('1')
    await data.noteEntryRevision(VAULT, LOGIN, '2')
    await data.noteEntryRevision(VAULT, LOGIN, '1')
    expect(floors.get(`${VAULT}:${LOGIN}`)).toBe('2')
    await expect(data.localEntryRevision(VAULT, AGENT)).resolves.toBeNull()
  })

  it('keeps nothing changeable when it could not be stored', async () => {
    const { data, cache } = setup()
    cache.raiseRevisionFloors = async () => { throw new Error('read-only store') }
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await data.refresh()
    expect(error.mock.calls.map(call => String(call[0]))).toEqual(['[palladin] entry revision floor not stored'])
    await expect(data.localEntryRevision(VAULT, LOGIN)).resolves.toBeNull()
    expect(BigInt((await data.entryRevisionFloor(VAULT, LOGIN))!)).toBeGreaterThan(1n)
    error.mockRestore()
  })

  it('survives a restart, and a copy that went back is not current', async () => {
    await setup().data.noteEntryRevision(VAULT, LOGIN, '2')
    const restarted = setup()
    await restarted.data.refresh()
    await expect(restarted.data.localEntryRevision(VAULT, LOGIN)).resolves.toBeNull()
    await expect(restarted.data.entryRevisionFloor(VAULT, LOGIN)).resolves.toBe('2')
    expect(floors.get(`${VAULT}:${LOGIN}`)).toBe('2')
  })
})

it('creates no MCP server through the generic Entry routes', async () => {
  const { data, client } = setup()
  await data.refresh()
  await expect(data.saveSharedCopy(mcpSecret as never, VAULT, async () => undefined)).rejects.toMatchObject({ code: 'unsupported-type' })
  expect(client.createEntry).not.toHaveBeenCalled()
})

describe('a passkey Entry', () => {
  // An importer may leave a custom field this release cannot show.
  const customFields = [
    { id: 'custom:0b5c7a8e-3f1d-4c2a-9e6b-1d2c3b4a5f60', label: 'PIN', type: 'concealed', value: '0000' },
    { id: 'custom:0b5c7a8e-3f1d-4c2a-9e6b-1d2c3b4a5f61', label: 'Code', type: 'totp', value: null },
  ]
  const fido2Extensions = { hmacCredentials: { alg: 'HS256', credWithUV: 'synthetic' } }
  function passkeySecret() {
    const { content } = createPasskey({ rpId: 'accounts.example.com', rpName: 'Example', userHandle: 'c3ludGhldGlj', username: 'ada@example.com',
      userDisplayName: 'Ada', algorithms: [-7, -49], createdAt: '2026-12-16T10:20:30Z' })
    const access = Object.fromEntries(['memberLabel', 'agentLabel', 'description', 'icon', 'color', 'entryType', 'notes',
      ...Object.keys(content).filter(field => field !== 'notes' && field !== 'customFields').map(field => `passkey.${field}`),
      'passkey.fido2Extensions', ...customFields.map(field => field.id)].map(field => [field, 'never']))
    return { ...loginSecret, entryType: 'passkey' as const, memberLabel: 'Example passkey', agentFieldAccess: access,
      content: { ...content, fido2Extensions, notes: 'Joint account', customFields } }
  }
  function setupPasskey() {
    const secret = passkeySecret()
    return { secret, ...setup([sealedHead(PASSKEY, index('passkey', 'Example passkey'), secret), sealedHead(LOGIN, index('credential', 'Login'), loginSecret)]) }
  }
  const scope = { vaultId: VAULT, entryId: PASSKEY }

  it('is listed for its site in the popup but never filled, signed in or suggested on the page', async () => {
    const { data } = setupPasskey()
    const documentId = 'a'.repeat(32)
    const tab = { id: 7, url: PAGE, documentId, browserDocumentId: 'browser-document' }
    const sendFill = vi.fn(async () => ({ status: 'filled' as const }))
    const deps = { data, sendFill, getActiveTab: async () => tab, openLoginTab: vi.fn(), captureFillSession: () => () => undefined } as unknown as VaultCommandDeps
    await expect(dispatchVaultCommand(deps, { type: 'vault/list' })).resolves.toMatchObject({
      list: { forSite: [{ id: PASSKEY, type: 4, username: 'ada@example.com', urlDomain: 'accounts.example.com' }, { id: LOGIN }] },
    })
    const blocked = { status: 'blocked', reason: 'not-fillable' }
    for (const type of ['vault/fill', 'vault/login'] as const) {
      await expect(dispatchVaultCommand(deps, { type, ...scope })).resolves.toEqual({ ok: true, fill: blocked })
    }
    for (const purpose of [undefined, 'totp'] as const) {
      for (const match of ['exact', 'related', 'tab-continuation'] as const) {
        await expect(fillInlineSelectedEntry(deps, tab, VAULT, PASSKEY, match, 'target', 'manual', purpose)).resolves.toEqual(blocked)
      }
    }
    expect(sendFill).not.toHaveBeenCalled()

    for (const url of [PAGE, 'https://www.example.com/login']) {
      const suggestions = await handleInlineAutofillContentMessage({
        getStatus: async () => 'unlocked' as SessionStatus, getMetadata: () => data.getMetadata(), fill: vi.fn(),
      }, { channel: 'palladin.inline-autofill.v1', type: 'inline/list', documentId },
      { id: 'extension', frameId: 0, documentId: 'browser-document', url, tab: { id: 7, url } } as chrome.runtime.MessageSender, 'extension')
      expect(suggestions).toMatchObject({ status: 'ready', entries: [{ entryId: LOGIN }] })
    }

    const runs = new OneClickRuns({ now: () => 0, newId: () => 'run', getStatus: async () => 'unlocked', getMetadata: () => data.getMetadata(),
      reportMissingPrompt: vi.fn(), lastSessionNotice: async () => null, rememberSessionNotice: async () => undefined,
      addresses: { clearTab: () => undefined } as never, filledEntry: () => null, openAddress: async () => false })
    await expect(runs.dispatch({ type: 'start', ...scope } as Parameters<typeof runs.dispatch>[0], tab)).resolves.toEqual({ status: 'idle' })
  })

  it('answers no login reveal and is no capture target', async () => {
    const { data, writer, client } = setupPasskey()
    const deps = { data, clipboard: { available: true, arm: vi.fn() } } as unknown as VaultCommandDeps
    for (const field of ['username', 'password', 'value', 'totp'] as const)
      await expect(dispatchVaultCommand(deps, { type: 'vault/reveal', field, ...scope })).resolves.toMatchObject({ ok: false, code: 'bad-request' })
    expect(deps.clipboard.arm).not.toHaveBeenCalled()

    const captured = { kind: 'login', username: 'ada@example.com', password: 'changed', previousPassword: null } as Parameters<typeof writer.choices>[0]
    const { targets } = await writer.choices(captured, PAGE)
    expect(targets.map(target => target.action === 'update' ? target.entryId : null)).toEqual([LOGIN])
    expect((await writer.totpChoices(PAGE)).flatMap(target => target.action === 'update' ? [target.entryId] : [])).toEqual([LOGIN])
    expect((await writer.signInTargets(PAGE)).credentials.map(target => target.entryId)).toEqual([LOGIN])
    await expect(writer.save(captured, PAGE, { ...targets[0]!, entryId: PASSKEY } as typeof targets[0], async () => true)).rejects.toThrow()
    await expect(writer.setEntrySignIn(VAULT, PASSKEY, { provider: 'google', account: null }, 'Sign-in', async () => true)).rejects.toThrow()
    expect(client.updateEntry).not.toHaveBeenCalled()
  })

  it('shows its details with the key closed until asked for, and refuses sharing and Agent access', async () => {
    const { data, shared, secret } = setupPasskey()
    const actions = new EntryActions({ ...shared, data, webUrl: () => 'https://web.example.test' })
    const request = vi.fn<WorkspaceOperation['request']>(async () => ({ id: GRANT, vaultId: VAULT, entryId: PASSKEY, agentId: AGENT, type: 'granular', methods: 'Inject' }))
    const operation = { signal: new AbortController().signal, assertCurrent: () => undefined, request }
    const detail = await actions.handle({ type: 'workspace/detail', ...scope }, operation)
    expect(detail).toEqual({ ok: true, data: { signIn: { status: 'unsupported' }, fields: [
      { id: 'passkey.rpId', label: '', type: 'text', value: 'accounts.example.com' },
      { id: 'passkey.username', label: '', type: 'text', value: 'ada@example.com' },
      { id: 'passkey.algorithm', label: '', type: 'text', value: 'ML-DSA-65' },
      { id: 'passkey.createdAt', label: '', type: 'text', value: '2026-12-16T10:20:30Z' },
      { id: 'passkey.privateKey', label: '', type: 'concealed', value: null },
      { id: 'notes', label: '', type: 'multiline', value: 'Joint account' },
      { id: customFields[0]!.id, label: 'PIN', type: 'concealed', value: null },
    ] } })
    await expect(actions.handle({ type: 'workspace/field', ...scope, fieldId: 'passkey.privateKey' }, operation))
      .resolves.toEqual({ ok: true, data: { value: secret.content.privateKey } })
    expect(request).not.toHaveBeenCalled()

    const commands = [
      { type: 'workspace/create-share', ...scope, operationId: GRANT, hours: 24, maximumReceipts: null, recipientEmail: null,
        protection: 'none', protectionSecret: null, notifyOnFirstReceipt: false },
      { type: 'workspace/review-grant', vaultId: VAULT, grantId: GRANT },
      { type: 'workspace/approve-grant', ...scope, grantId: GRANT, revision: '1', methods: 4, fields: ['passkey.privateKey'],
        selection: 'all', policy: { kind: 'lifetime' } },
    ] as WorkspaceCommand[]
    for (const command of commands) await expect(actions.handle(command, operation)).rejects.toMatchObject({ code: 'invalid' })
    expect(request.mock.calls.filter(([, method]) => method !== 'GET')).toEqual([])
  })

  it('moves to Recently Deleted with its complete content', async () => {
    const { data, client, secret } = setupPasskey()
    projection.openDiscoveryKey.mockReturnValueOnce(await openDiscoveryKey())
    await data.deleteEntry(VAULT, PASSKEY)
    const sent = client.deleteEntry.mock.calls[0]![1]
    const opened = await openCurrentMemberSecret(sent.newEntryKey, sent.memberSecret, await openVaultKey(),
      { organizationId: USER, vaultId: VAULT, entryId: PASSKEY, revision: '2' })
    expect(opened).toEqual(secret)
  })
})
