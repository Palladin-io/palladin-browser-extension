import { KEY_WRAPPER_SUITE } from '@palladin/crypto'
import { describe, expect, it, vi } from 'vitest'

import {
  Protocol2MutationConflictError,
  Protocol2ResetRequiredError,
  Protocol2VaultClient,
} from './client'
import validSnapshotFixture from './fixtures/current-member-entry-sync-v2/vectors/valid-snapshot.json'

const API = 'https://api.test'
const TOKEN = 'opaque-access-token'
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111'
const VAULT_ID = '22222222-2222-4222-8222-222222222222'
const MEMBER_ID = '33333333-3333-4333-8333-333333333333'
const ENTRY_ID = '44444444-4444-4444-8444-444444444444'

function json(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function scope() {
  return {
    organizationId: ORGANIZATION_ID,
    vaultId: VAULT_ID,
    entryId: null,
    grantOrRequestId: null,
    agentId: null,
    memberId: null,
  }
}

function vaultEnvelope(
  purpose: 'memberVaultMetadata' | 'vaultDiscoveryKey' | 'vaultAgentMessagePrivateKey' | 'vaultManifestSigningPrivateKey',
  keyVersion: number,
  binding: Record<string, never> | { wrappingVaultKeyVersion: number },
) {
  return {
    descriptor: {
      protocolVersion: 2,
      cryptoSuiteId: 'palladin-vault-xchacha-v1',
      purpose,
      scope: scope(),
      resourceRevision: '1',
      keyVersion,
      memberKeyGeneration: 1,
      binding,
    },
    encodedSuitePayload: 'encoded-payload',
  }
}

function vaultDetail(metadataRevision: unknown = '1') {
  return {
    id: VAULT_ID,
    organizationId: ORGANIZATION_ID,
    isDefault: true,
    protocolVersion: 2,
    memberSequence: '1',
    discoverySequence: '1',
    metadataRevision,
    memberKeyGeneration: 1,
    currentKeyEpoch: {
      vaultKeyVersion: 1,
      vdkVersion: 1,
      agentMessageKeyVersion: 1,
      manifestSigningKeyVersion: 1,
    },
    memberVaultMetadata: vaultEnvelope('memberVaultMetadata', 1, {}),
    memberVaultKey: {
      wrappedVaultKey: {
        descriptor: {
          protocolVersion: 2,
          wrapperSuiteId: KEY_WRAPPER_SUITE.active,
          purpose: 'memberVaultKey',
          scope: { organizationId: ORGANIZATION_ID, vaultId: VAULT_ID, memberId: MEMBER_ID },
          resourceRevision: '1',
          wrappedKeyVersion: 1,
          memberKeyGeneration: 1,
          recipientKeyKind: 'memberEncryption',
          recipientKeyVersion: 1,
          recipientFingerprint: 'recipient-fingerprint',
        },
        encodedSealedKeyPackage: 'sealed-key-package',
      },
    },
    discoveryKey: vaultEnvelope('vaultDiscoveryKey', 1, { wrappingVaultKeyVersion: 1 }),
    vaultPrivateKeys: [
      vaultEnvelope('vaultAgentMessagePrivateKey', 1, { wrappingVaultKeyVersion: 1 }),
      vaultEnvelope('vaultManifestSigningPrivateKey', 1, { wrappingVaultKeyVersion: 1 }),
    ],
    vaultAgentMessageKeySuiteId: KEY_WRAPPER_SUITE.active,
    vaultAgentMessagePublicKey: {
      protocolVersion: 2,
      schemeId: KEY_WRAPPER_SUITE.active,
      keyKind: 'agentMessage',
      keyVersion: 1,
      encodedPublicKey: 'agent-message-public-key',
      fingerprint: 'agent-message-fingerprint',
    },
    vaultManifestSigningPublicKey: {
      protocolVersion: 2,
      schemeId: 'palladin-ed25519-v1',
      keyKind: 'manifestSigning',
      keyVersion: 1,
      encodedPublicKey: 'manifest-signing-public-key',
      fingerprint: 'manifest-signing-fingerprint',
    },
    createdAt: '2026-08-16T12:00:00Z',
    updatedAt: '2026-08-16T12:00:00Z',
    memberCount: 1,
    entryCount: 0,
    activeGrantCount: 0,
  }
}

function accessContext() {
  return {
    contextVersion: 1,
    principalId: MEMBER_ID,
    organizationId: ORGANIZATION_ID,
    organizationMembershipGeneration: '7',
    vaultId: VAULT_ID,
    memberId: MEMBER_ID,
    memberKeyGeneration: 1,
    vaultKeyVersion: 1,
    memberRecipientKeyVersion: 1,
    memberRecipientKeyFingerprint: 'recipient-fingerprint',
    offlinePolicy: '24h',
    offlinePolicyVersion: 1,
    issuedAt: '2026-08-29T08:00:00Z',
    notAfter: '2026-08-30T08:00:00Z',
  }
}

function snapshot(items: unknown[], snapshotBaseSequence = '1') {
  return {
    snapshotBaseSequence,
    accessContext: accessContext(),
    memberVaultKey: vaultDetail().memberVaultKey,
    items,
    nextCursor: null,
  }
}

function syncHead(state: 'active' | 'archived' | 'deleted' | number) {
  const entryScope = {
    organizationId: ORGANIZATION_ID,
    vaultId: VAULT_ID,
    entryId: ENTRY_ID,
    grantOrRequestId: null,
    agentId: null,
    memberId: null,
  }
  const envelope = (
    purpose: 'memberIndex' | 'memberSecret' | 'entryDekByVaultKey',
    binding: Record<string, never> | { wrappingVaultKeyVersion: number } | { operation: 'updated' },
  ) => ({
    descriptor: {
      protocolVersion: 2,
      cryptoSuiteId: 'palladin-vault-xchacha-v1',
      purpose,
      scope: entryScope,
      resourceRevision: '1',
      keyVersion: 1,
      memberKeyGeneration: 1,
      binding,
    },
    encodedSuitePayload: 'encoded-payload',
  })
  return {
    entryId: ENTRY_ID,
    kind: 'head',
    state,
    updatedAt: '2026-08-16T12:00:00Z',
    currentRevision: '1',
    memberIndexRevision: '1',
    currentKeyVersion: 1,
    entryKey: envelope('entryDekByVaultKey', { wrappingVaultKeyVersion: 1 }),
    memberIndex: envelope('memberIndex', {}),
    memberSecret: envelope('memberSecret', { operation: 'updated' }),
  }
}

describe('Protocol2VaultClient transport boundary', () => {
  it('accepts the frozen Policy 2 complete-head fixture without a per-Entry response', async () => {
    const fixture = validSnapshotFixture as { response: unknown }
    const client = new Protocol2VaultClient(async () => json(fixture.response), API)

    await expect(client.snapshot(TOKEN, VAULT_ID, null)).resolves.toMatchObject({
      snapshotBaseSequence: '12',
      items: [{ kind: 'head', state: 'active', memberSecret: expect.any(Object) }],
    })
  })

  it('paginates the strict Vault list and authenticates without logging values', async () => {
    const doFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
      return json({ vaults: [], total: 0 })
    })

    await expect(new Protocol2VaultClient(doFetch, API).listVaults(TOKEN)).resolves.toEqual([])
    expect(String(doFetch.mock.calls[0]?.[0])).toBe(`${API}/api/vaults?limit=200&offset=0`)
  })

  it('accepts the list summary with the server-owned metadata revision', async () => {
    const {
      organizationId: _organizationId,
      vaultAgentMessageKeySuiteId: _suiteId,
      vaultAgentMessagePublicKey: _messageKey,
      vaultManifestSigningPublicKey: _signingKey,
      ...summary
    } = vaultDetail()
    const client = new Protocol2VaultClient(async () => json({ vaults: [summary], total: 1 }), API)

    await expect(client.listVaults(TOKEN)).resolves.toMatchObject([{ id: VAULT_ID, metadataRevision: '1' }])
  })

  it('requests a token refresh only for HTTP 401', async () => {
    const client = new Protocol2VaultClient(async () => json({}, 401), API)

    await expect(client.listVaults(TOKEN)).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('does not treat an authorization HTTP 403 as an expired session', async () => {
    const client = new Protocol2VaultClient(async () => json({}, 403), API)

    await expect(client.listVaults(TOKEN)).rejects.toMatchObject({ code: 'network' })
  })

  it('rejects a declared body above the hard byte budget before parsing', async () => {
    const doFetch = vi.fn(async () => new Response(new ReadableStream(), {
      status: 200,
      headers: { 'content-length': String(4 * 1024 * 1024 + 1) },
    }))

    await expect(new Protocol2VaultClient(doFetch, API).listVaults(TOKEN))
      .rejects.toMatchObject({ code: 'network' })
  })

  it('sends frozen protocol headers and a bounded snapshot page size', async () => {
    const doFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('X-Palladin-Vault-Protocol')).toBe('2')
      expect(headers.get('X-Palladin-Sync-Policy')).toBe('2')
      expect(JSON.parse(String(init?.body))).toEqual({ vaultId: VAULT_ID, cursor: null, pageSize: 100 })
      expect(String(_input)).toBe(`${API}/api/vaults/${VAULT_ID}/current-entries/sync/snapshot`)
      return json(snapshot([], '0'))
    })

    await expect(new Protocol2VaultClient(doFetch, API).snapshot(TOKEN, VAULT_ID, null))
      .resolves.toMatchObject({
        snapshotBaseSequence: '0',
        accessContext: accessContext(),
        items: [],
        nextCursor: null,
      })
  })

  it.each([
    'active',
    'archived',
    'deleted',
  ] as const)('accepts the frozen current-entry state %s', async (wireState) => {
    const client = new Protocol2VaultClient(async () => json(snapshot([syncHead(wireState)])), API)

    const page = await client.snapshot(TOKEN, VAULT_ID, null)
    expect(page.items[0]?.state).toBe(wireState)
  })

  it.each([0, 1, 2, 3])('rejects the retired numeric EntryState wire value %i', async (wireState) => {
    const client = new Protocol2VaultClient(async () => json(snapshot([syncHead(wireState)])), API)

    await expect(client.snapshot(TOKEN, VAULT_ID, null))
      .rejects.toMatchObject({ code: 'network' })
  })

  it('fails closed on unknown response fields', async () => {
    const doFetch = vi.fn(async () => json({ vaults: [], total: 0, plaintextName: 'must-not-pass' }))

    await expect(new Protocol2VaultClient(doFetch, API).listVaults(TOKEN))
      .rejects.toMatchObject({ code: 'network' })
  })

  it('accepts the strict GET detail with authoritative top-level metadata revision', async () => {
    const client = new Protocol2VaultClient(async () => json(vaultDetail()), API)

    await expect(client.getVault(TOKEN, VAULT_ID)).resolves.toMatchObject({
      id: VAULT_ID,
      organizationId: ORGANIZATION_ID,
      metadataRevision: '1',
    })
  })

  it('rejects an algorithm-named Vault message key kind', async () => {
    const body = vaultDetail()
    body.vaultAgentMessagePublicKey = { ...body.vaultAgentMessagePublicKey, keyKind: 'agentMessageX25519' }
    const client = new Protocol2VaultClient(async () => json(body), API)

    await expect(client.getVault(TOKEN, VAULT_ID)).rejects.toMatchObject({ code: 'network' })
  })

  it('accepts a Vault signed with the hybrid suite the core creates and rejects an unregistered suite', async () => {
    const hybrid = vaultDetail()
    hybrid.vaultManifestSigningPublicKey = { ...hybrid.vaultManifestSigningPublicKey, schemeId: 'palladin-ed25519-mldsa65-v1' }
    await expect(new Protocol2VaultClient(async () => json(hybrid), API).getVault(TOKEN, VAULT_ID)).resolves.toBeDefined()
    const unknown = vaultDetail()
    unknown.vaultManifestSigningPublicKey = { ...unknown.vaultManifestSigningPublicKey, schemeId: 'palladin-unknown-v9' }
    await expect(new Protocol2VaultClient(async () => json(unknown), API).getVault(TOKEN, VAULT_ID)).rejects.toMatchObject({ code: 'network' })
  })

  it('rejects the retired algorithm-named manifest signing key kind', async () => {
    const body = vaultDetail()
    body.vaultManifestSigningPublicKey = { ...body.vaultManifestSigningPublicKey, keyKind: 'manifestSigningEd25519' }
    const client = new Protocol2VaultClient(async () => json(body), API)

    await expect(client.getVault(TOKEN, VAULT_ID)).rejects.toMatchObject({ code: 'network' })
  })

  it.each([
    { name: 'missing', revision: undefined },
    { name: 'a JSON number', revision: 1 },
    { name: 'non-canonical decimal', revision: '01' },
    { name: 'u64 overflow', revision: '18446744073709551616' },
  ])('fails closed when GET metadataRevision is $name', async ({ revision }) => {
    const body = vaultDetail(revision)
    if (revision === undefined) delete (body as { metadataRevision?: unknown }).metadataRevision
    const client = new Protocol2VaultClient(async () => json(body), API)

    await expect(client.getVault(TOKEN, VAULT_ID)).rejects.toMatchObject({ code: 'network' })
  })

  it('maps a valid retention-floor conflict to reset-required', async () => {
    const doFetch = vi.fn(async () => json({
      outcome: 'resetRequired',
      currentSequence: '10',
      minRetainedSequence: '4',
      newSnapshotRequired: true,
    }, 409))

    await expect(new Protocol2VaultClient(doFetch, API).delta(TOKEN, VAULT_ID, '1', null))
      .rejects.toBeInstanceOf(Protocol2ResetRequiredError)
  })

  it('uses a server-issued Entry id and sends the canonical create body unchanged', async () => {
    const doFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/creation-challenges')) {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({ vaultId: VAULT_ID, count: 1 })
        return json({
          items: [{
            entryId: '33333333-3333-4333-8333-333333333333',
            expiresAt: '2026-08-16T12:00:00Z',
          }],
        })
      }
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toMatchObject({
        vaultId: VAULT_ID,
        entryId: '33333333-3333-4333-8333-333333333333',
        deliveryPolicy: 'standard',
      })
      return json({ id: '33333333-3333-4333-8333-333333333333', currentRevision: '1' }, 201)
    })
    const client = new Protocol2VaultClient(doFetch, API)
    const entryId = await client.issueEntryCreationChallenge(TOKEN, VAULT_ID)
    await expect(client.createEntry(TOKEN, {
      vaultId: VAULT_ID,
      entryId,
      entryKey: {} as never,
      memberIndex: {} as never,
      memberSecret: {} as never,
      agentDiscovery: null,
      deliveryPolicy: 'standard',
    })).resolves.toMatchObject({ currentRevision: '1' })
  })

  it('keeps a canonical mutation conflict distinct so the UI never claims it saved', async () => {
    const client = new Protocol2VaultClient(async () => json({}, 409), API)
    await expect(client.updateEntry(TOKEN, {
      vaultId: VAULT_ID,
      entryId: '33333333-3333-4333-8333-333333333333',
      baseRevision: '1',
      newEntryKey: {} as never,
      memberSecret: {} as never,
      memberIndex: {} as never,
      agentDiscoveryChanged: false,
      agentDiscovery: null,
      deliveryPolicy: 'standard',
      grantEnvelopes: [],
    })).rejects.toBeInstanceOf(Protocol2MutationConflictError)
  })
})


describe('Entry deletion transport', () => {
  const request = {
    vaultId: VAULT_ID, entryId: ENTRY_ID, baseRevision: '7',
    newEntryKey: {} as never, memberSecret: {} as never, memberIndex: {} as never,
  }
  it('posts the encrypted lifecycle transition to the canonical member endpoint', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => json({ state: 'deleted', currentRevision: '8' }))
    await new Protocol2VaultClient(fetch, API).deleteEntry(TOKEN, request)
    expect(fetch).toHaveBeenCalledWith(`${API}/api/vaults/${VAULT_ID}/entries/${ENTRY_ID}/delete`, expect.objectContaining({
      method: 'POST', body: JSON.stringify(request),
    }))
    const headers = fetch.mock.calls[0]?.[1]?.headers as Headers
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`)
  })
  it.each([401, 403, 404, 409, 500])('rejects HTTP %s instead of reporting deletion', async (status) => {
    const fetch = vi.fn(async () => json({}, status))
    await expect(new Protocol2VaultClient(fetch, API).deleteEntry(TOKEN, request)).rejects.toThrow()
  })
})
