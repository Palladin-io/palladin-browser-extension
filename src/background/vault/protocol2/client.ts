import type { currentVaultPlaintext, CanonicalEntryEnvelopes, buildCanonicalGrantEnvelope, ScriptExecutionEncryptedPackageV1 } from '@palladin/crypto'
import type { EntryGrantContext } from './grant-context'
import { z } from 'zod'

import type { LoginAddressReport, ReportAnswer } from '../../signin/login-address-reports'
import { VaultClientError, type FetchLike } from '../transport'
import {
  canonicalEntryDetailSchema,
  deltaSchema,
  encryptedVaultSummarySchema,
  listVaultsSchema,
  resetSchema,
  snapshotSchema,
  type EncryptedVaultSummary,
  type EncryptedVaultListSummary,
  type MemberDeltaPage,
  type MemberSnapshotPage,
} from './contracts'

const MAXIMUM_RESPONSE_BYTES = 4 * 1024 * 1024
const MAXIMUM_VAULTS = 1_000
const PAGE_SIZE = 100

const syncHeaders = {
  'content-type': 'application/json',
  'X-Palladin-Vault-Protocol': '2',
  'X-Palladin-Sync-Policy': '2',
}

export class Protocol2ResetRequiredError extends Error {
  constructor(readonly reset: z.infer<typeof resetSchema>) {
    super('Vault member sync requires a fresh snapshot')
    this.name = 'Protocol2ResetRequiredError'
  }
}

export class Protocol2AccessDeniedError extends Error {
  constructor() {
    super('Vault member access was denied')
    this.name = 'Protocol2AccessDeniedError'
  }
}

/** A canonical mutation was rejected atomically (grant coverage or stale head). */
export class Protocol2MutationConflictError extends Error {
  constructor() {
    super('Vault mutation requires a newer canonical transition')
    this.name = 'Protocol2MutationConflictError'
  }
}

const creationChallengeSchema = z.object({
  items: z.array(z.object({
    entryId: z.string().uuid(),
    expiresAt: z.string(),
  }).strict()).min(1).max(500),
}).strict()

const entryUsageSchema = z.object({
  revision: z.number(),
  memberKeyVersion: z.number().nullable(),
  payload: z.string().nullable(),
})
type EntryUsageDocument = z.infer<typeof entryUsageSchema>

/** The items are supplied by other users; `LoginAddressCatalog` checks each one. */
const loginCatalogSchema = z.object({ items: z.array(z.unknown()) })

const createEntryResponseSchema = z.object({
  id: z.string().uuid(),
  currentRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
}).strict()

const updateEntryResponseSchema = z.object({
  currentRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
}).strict()

/** `callOnly` marks an MCP server, which has its own create and update endpoints. */
export type EntryDeliveryPolicy = 'standard' | 'execOnly' | 'injectOnly' | 'callOnly'

export interface CreateCanonicalEntryRequest extends CanonicalEntryEnvelopes {
  readonly vaultId: string
  readonly entryId: string
  readonly deliveryPolicy: EntryDeliveryPolicy
}

export interface UpdateCanonicalEntryRequest {
  readonly vaultId: string
  readonly entryId: string
  readonly baseRevision: string
  readonly newEntryKey: CanonicalEntryEnvelopes['entryKey']
  readonly memberSecret: CanonicalEntryEnvelopes['memberSecret']
  readonly memberIndex: CanonicalEntryEnvelopes['memberIndex']
  readonly agentDiscoveryChanged: boolean
  readonly agentDiscovery: CanonicalEntryEnvelopes['agentDiscovery']
  readonly deliveryPolicy: EntryDeliveryPolicy
  readonly grantEnvelopes: readonly Awaited<ReturnType<typeof buildCanonicalGrantEnvelope>>[]
  readonly scriptGrantPackages?: readonly ScriptExecutionEncryptedPackageV1[]
}

export interface DeleteCanonicalEntryRequest {
  readonly vaultId: string
  readonly entryId: string
  readonly baseRevision: string
  readonly newEntryKey: CanonicalEntryEnvelopes['entryKey']
  readonly memberSecret: CanonicalEntryEnvelopes['memberSecret']
  readonly memberIndex: CanonicalEntryEnvelopes['memberIndex']
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get('content-length')
  if (declared !== null) {
    const size = Number(declared)
    if (!Number.isSafeInteger(size) || size < 0 || size > MAXIMUM_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined)
      throw new VaultClientError('network', 'Vault response exceeds hard byte limit')
    }
  }
  if (!response.body) throw new VaultClientError('network', 'Vault response has no body')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAXIMUM_RESPONSE_BYTES) {
        throw new VaultClientError('network', 'Vault response exceeds hard byte limit')
      }
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new VaultClientError('network', 'Vault response is not canonical JSON transport')
  }
}

export class Protocol2VaultClient {
  constructor(
    private readonly doFetch: FetchLike,
    private readonly apiUrlSource: string | (() => string),
  ) {}

  private get apiUrl(): string {
    return typeof this.apiUrlSource === 'function' ? this.apiUrlSource() : this.apiUrlSource
  }

  private async request(
    path: string,
    accessToken: string,
    init: RequestInit = {},
  ): Promise<Response> {
    let response: Response
    try {
      const headers = new Headers(init.headers)
      headers.set('authorization', `Bearer ${accessToken}`)
      response = await this.doFetch(`${this.apiUrl}${path}`, {
        ...init,
        headers,
      })
    } catch {
      throw new VaultClientError('network', `Request to ${path} failed`)
    }
    if (response.status === 401) {
      throw new VaultClientError('unauthorized', `Auth rejected at ${path}`)
    }
    return response
  }

  private async parse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    if (!response.ok) {
      throw new VaultClientError('network', `Vault request returned ${response.status}`)
    }
    try {
      return schema.parse(await readBoundedJson(response))
    } catch (error) {
      if (error instanceof VaultClientError) throw error
      throw new VaultClientError('network', 'Vault response failed strict validation')
    }
  }

  /** The account's encrypted Entry usage document; see `docs/AUTOFILL-POLICY.md`. */
  async getEntryUsage(accessToken: string, signal: AbortSignal): Promise<EntryUsageDocument> {
    return this.parse(await this.request('/api/account/entry-usage', accessToken, { signal }), entryUsageSchema)
  }

  /** False when the expected revision or member key version is no longer current. */
  async putEntryUsage(
    accessToken: string,
    document: { expectedRevision: number; memberKeyVersion: number; payload: string },
    signal: AbortSignal,
  ): Promise<boolean> {
    const response = await this.request('/api/account/entry-usage', accessToken, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(document), signal,
    })
    if (response.status === 409) return false
    if (!response.ok) throw new VaultClientError('network', 'Entry usage update failed')
    return true
  }

  /** The whole published catalog, or null when `etag` is still current. */
  async getLoginAddressCatalog(
    accessToken: string,
    etag: string | null,
    signal: AbortSignal,
  ): Promise<{ etag: string | null; items: unknown[] } | null> {
    const response = await this.request('/api/login-addresses/catalog', accessToken, {
      cache: 'no-store', signal, ...(etag === null ? {} : { headers: { 'if-none-match': etag } }),
    })
    if (response.status === 304) return null
    const { items } = await this.parse(response, loginCatalogSchema)
    return { etag: response.headers.get('etag'), items }
  }

  async reportLoginAddress(accessToken: string, report: LoginAddressReport, signal: AbortSignal): Promise<ReportAnswer> {
    const response = await this.request('/api/login-addresses/observations', accessToken, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report), signal,
    })
    return response.ok ? 'accepted' : response.status === 400 ? 'rejected' : 'later'
  }

  async getCatalogIcon(accessToken: string, assetId: string): Promise<currentVaultPlaintext.PublicAssetVaultIconV1> {
    const response = await this.request('/api/public-assets/by-ids', accessToken, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assetIds: [assetId] }),
    })
    if (!response.ok) throw new VaultClientError('network', 'Icon unavailable')
    const page = await readBoundedJson(response) as { items: { id: string; revision: number; url: string }[] }
    const asset = page.items.find(item => item.id === assetId)
    if (!asset) throw new VaultClientError('network', 'Icon unavailable')
    return { kind: 'publicAsset', assetId, revision: asset.revision, url: asset.url }
  }

  async resolveWebsiteIcon(
    accessToken: string,
    input: string,
  ): Promise<currentVaultPlaintext.PublicAssetVaultIconV1 | null> {
    let hostname: string
    try {
      hostname = new URL(input.includes('://') ? input : `https://${input}`).hostname.toLowerCase().replace(/\.$/, '')
    } catch { return null }
    if (hostname.length > 253 || !hostname.includes('.') || hostname.endsWith('.local')
      || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
      || !hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null

    // Branding is optional: a stalled catalog must never prevent saving a password.
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5_000)
    try {
      while (!controller.signal.aborted) {
        const response = await this.request('/api/public-assets/website-icons/ensure', accessToken, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hostnames: [hostname] }),
          credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error',
          signal: controller.signal,
        })
        if (!response.ok) return null
        const body = await readBoundedJson(response) as { items: Array<{
          hostname: string; status: string;
          asset: { id: string; revision: number; url: string } | null;
        }> }
        const item = body.items.find(candidate => candidate.hostname === hostname)
        if (item?.status === 'ready' && item.asset) {
          return { kind: 'publicAsset', assetId: item.asset.id, revision: item.asset.revision, url: item.asset.url }
        }
        if (item?.status !== 'pending') return null
        await new Promise(resolve => setTimeout(resolve, 500))
      }
    } catch (error) {
      if (error instanceof VaultClientError && error.code === 'unauthorized') throw error
    } finally { clearTimeout(timeout) }
    return null
  }

  async listVaults(accessToken: string, signal?: AbortSignal): Promise<EncryptedVaultListSummary[]> {
    const vaults: EncryptedVaultListSummary[] = []
    let offset = 0
    let total: number | undefined
    do {
      const response = await this.request(
        `/api/vaults?limit=200&offset=${offset}`,
        accessToken,
        { ...(signal ? { signal } : {}) },
      )
      const page = await this.parse(response, listVaultsSchema)
      if (page.total > MAXIMUM_VAULTS) {
        throw new VaultClientError('network', 'Vault count exceeds unlocked client budget')
      }
      vaults.push(...page.vaults)
      offset += page.vaults.length
      total = page.total
      if (page.vaults.length === 0 && offset < total) {
        throw new VaultClientError('network', 'Vault pagination made no progress')
      }
    } while (offset < total)
    return vaults
  }

  async getVault(accessToken: string, vaultId: string, signal?: AbortSignal): Promise<EncryptedVaultSummary> {
    const response = await this.request(
      `/api/vaults/${encodeURIComponent(vaultId)}`,
      accessToken,
      { ...(signal ? { signal } : {}) },
    )
    if (response.status === 403) throw new Protocol2AccessDeniedError()
    const vault = await this.parse(response, encryptedVaultSummarySchema)
    if (vault.id !== vaultId) {
      throw new VaultClientError('network', 'Vault response id does not match the requested Vault')
    }
    return vault
  }

  async snapshot(
    accessToken: string,
    vaultId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<MemberSnapshotPage> {
    const response = await this.request(
      `/api/vaults/${encodeURIComponent(vaultId)}/current-entries/sync/snapshot`,
      accessToken,
      { method: 'POST', headers: syncHeaders, body: JSON.stringify({ vaultId, cursor, pageSize: PAGE_SIZE }), ...(signal ? { signal } : {}) },
    )
    if (response.status === 403) throw new Protocol2AccessDeniedError()
    return this.parse(response, snapshotSchema)
  }

  async delta(
    accessToken: string,
    vaultId: string,
    afterSequence: string | null,
    continuationCursor: string | null,
    signal?: AbortSignal,
  ): Promise<MemberDeltaPage> {
    const response = await this.request(
      `/api/vaults/${encodeURIComponent(vaultId)}/current-entries/sync/delta`,
      accessToken,
      {
        method: 'POST',
        headers: syncHeaders,
        body: JSON.stringify(continuationCursor
          ? { vaultId, continuationCursor, pageSize: PAGE_SIZE }
          : { vaultId, afterSequence, pageSize: PAGE_SIZE }),
        ...(signal ? { signal } : {}),
      },
    )
    if (response.status === 403) throw new Protocol2AccessDeniedError()
    if (response.status === 409) {
      try {
        throw new Protocol2ResetRequiredError(resetSchema.parse(await readBoundedJson(response)))
      } catch (error) {
        if (error instanceof Protocol2ResetRequiredError) throw error
        throw new VaultClientError('network', 'Invalid reset-required response')
      }
    }
    return this.parse(response, deltaSchema)
  }

  async getEntry(accessToken: string, vaultId: string, entryId: string, signal?: AbortSignal) {
    return this.parse(
      await this.request(
        `/api/vaults/${encodeURIComponent(vaultId)}/entries/${encodeURIComponent(entryId)}`,
        accessToken,
        { ...(signal ? { signal } : {}) },
      ),
      canonicalEntryDetailSchema,
    )
  }

  async getActiveGrants(accessToken: string, vaultId: string): Promise<EntryGrantContext[]> {
    const grants: EntryGrantContext[] = []
    const visited = new Set<string>()
    let cursor: string | null = null
    do {
      const query = new URLSearchParams({ vaultId, status: 'active', pageSize: '100' })
      if (cursor !== null) query.set('cursor', cursor)
      const response = await this.request(`/api/grants?${query}`, accessToken)
      if (!response.ok) throw new VaultClientError('network', 'Active grants are unavailable')
      const page = await readBoundedJson(response) as { items: EntryGrantContext[]; nextCursor?: string | null }
      grants.push(...page.items)
      cursor = page.nextCursor ?? null
      if (grants.length > 10_000 || (cursor !== null && visited.has(cursor))) {
        throw new VaultClientError('network', 'Active grant pagination exceeded its budget')
      }
      if (cursor !== null) visited.add(cursor)
    } while (cursor !== null)
    return grants
  }

  async issueEntryCreationChallenge(
    accessToken: string,
    vaultId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const response = await this.request(
      `/api/vaults/${encodeURIComponent(vaultId)}/entries/creation-challenges`,
      accessToken,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vaultId, count: 1 }),
        ...(signal ? { signal } : {}),
      },
    )
    const parsed = await this.parse(response, creationChallengeSchema)
    return parsed.items[0]!.entryId
  }

  async createEntry(
    accessToken: string,
    request: CreateCanonicalEntryRequest,
    signal?: AbortSignal,
  ): Promise<{ id: string; currentRevision: string }> {
    const response = await this.request(
      `/api/vaults/${encodeURIComponent(request.vaultId)}/entries`,
      accessToken,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        ...(signal ? { signal } : {}),
      },
    )
    if (response.status === 409) throw new Protocol2MutationConflictError()
    return this.parse(response, createEntryResponseSchema)
  }

  async deleteEntry(accessToken: string, request: DeleteCanonicalEntryRequest): Promise<void> {
    const response = await this.request(
      `/api/vaults/${encodeURIComponent(request.vaultId)}/entries/${encodeURIComponent(request.entryId)}/delete`,
      accessToken,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) },
    )
    if (response.status === 403) throw new Protocol2AccessDeniedError()
    if (response.status === 409) throw new Protocol2MutationConflictError()
    if (!response.ok) throw new VaultClientError('network', 'Entry deletion failed')
  }

  async updateEntry(
    accessToken: string,
    request: UpdateCanonicalEntryRequest,
    signal?: AbortSignal,
  ): Promise<{ currentRevision: string }> {
    const response = await this.request(
      `/api/vaults/${encodeURIComponent(request.vaultId)}/entries/${encodeURIComponent(request.entryId)}`,
      accessToken,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        ...(signal ? { signal } : {}),
      },
    )
    if (response.status === 409) throw new Protocol2MutationConflictError()
    return this.parse(response, updateEntryResponseSchema)
  }
}
