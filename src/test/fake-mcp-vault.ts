/** The Vault API for MCP servers over real sealed objects. It answers as the backend does: leases, revisions and the set of grant packages. */
import { randomBytes, randomUUID } from 'node:crypto';
import { generateAgentKeyPair, openMcpAccessPackageAsAgent } from '@palladin/crypto-testing';
import {
  encodeBase64Url, mcpKeyHandles, openCurrentMemberSecret, openMcpCatalog, openMcpGrantScope, openMcpTokenState, openMcpToolPolicy,
  sealCurrentCanonicalEntry, sealMcpGrantScope, vaultSigningPublicKeyContract, type currentVaultPlaintext, type McpObjectEnvelope,
} from '@palladin/crypto';
import { ORG, USER, VAULT, vaultKeys as keys } from './fake-vault-keys';
import type { MemberKey } from '../shared/crypto/member-key';
import type { McpMemberSecret, Protocol2SessionAccessor } from '../background/vault/protocol2/service';
import { VaultKeyEpochFloor } from '../background/vault/protocol2/key-epoch-floor';
import { Protocol2CredentialWriter } from '../background/vault/protocol2/credential-writer';
import type { McpServerResponse } from '../background/workspace/mcp-server';
import { McpVaults } from '../background/mcp/vault';
import { WorkspaceService, type WorkspaceDependencies } from '../background/workspace/service';

type MemberSecret = currentVaultPlaintext.MemberSecretV1;
const permissionsToken = (permissions: number) => `e.${btoa(JSON.stringify({ permissions, org_id: ORG }))}.s`;

interface StoredEntry { revision: bigint; detail: Record<string, unknown>; envelopes: object }
interface StoredServer extends McpServerResponse {
  keyEntryId: string | null;
  stateKeyVersion: number;
  connectionReason: string | null;
  stateKeyRotationRequired: boolean;
  lease: { token: string; until: number } | null;
}
interface StoredGrant {
  grantId: string; agentId: string; agent: ReturnType<typeof generateAgentKeyPair>; mcpEntryId: string; packageRevision: bigint; expiresAt: string | null;
  memberScope: McpObjectEnvelope; package: unknown;
  /** Revoked; a stale or hostile server may still list it. */
  revoked?: boolean;
}
interface PackageBody { package: { grantId: string }; memberScope: McpObjectEnvelope }
// Request bodies of this fake are read as loosely as a JSON transport gives them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, readonly headers: Record<string, string> = {}) { super(code); }
}

export class FakeMcpVault {
  readonly entries = new Map<string, StoredEntry>();
  readonly servers = new Map<string, StoredServer>();
  readonly grants: StoredGrant[] = [];
  readonly requests: { method: string; path: string; body: Body }[] = [];
  private readonly scripts: { method: string; suffix: string; before?: () => Response | undefined | Promise<Response | undefined>; loseAnswer: boolean }[] = [];
  /** The next matching request is refused, delayed or changed before it is carried out. */
  before(method: string, suffix: string, run: () => Response | undefined | Promise<Response | undefined>): void { this.scripts.push({ method, suffix, before: run, loseAnswer: false }); }
  /** The next matching request is carried out, but its answer never arrives. */
  failAfter(method: string, suffix: string): void { this.scripts.push({ method, suffix, loseAnswer: true }); }
  clientMetadataUrl: string | null = null;
  permissions = 8 | 32;
  /** Field and Script grants, as the Vault API lists them. */
  activeGrants: object[] = [];
  icons = new Map<string, string>();
  now = () => Date.now();
  private unlocked: object | null = {};
  private creations = new Map<string, string>();
  readonly service: WorkspaceService;
  readonly vaults: McpVaults;

  readonly session: Protocol2SessionAccessor = {
    getMemberKey: () => this.unlocked as MemberKey | null, getUserId: async () => USER,
    getAccessToken: async () => this.unlocked ? permissionsToken(this.permissions) : null, refreshAccessToken: async () => null,
  };
  /** A local copy that lags behind or runs ahead of the API, by Entry. */
  readonly localRevisions = new Map<string, string>();
  /** The API answers with this older detail of an Entry. */
  readonly replayed = new Map<string, object>();
  private readonly floor = new Map<string, bigint>();
  /** The ended grants this account recorded, by grant id. */
  readonly ended = new Map<string, { vaultId: string; entryId: string }>();
  readonly data = {
    endedMcpGrants: async (vaultId: string, entryId: string) =>
      [...this.ended].filter(([, grant]) => grant.vaultId === vaultId && grant.entryId === entryId).map(([grantId]) => grantId),
    recordEndedMcpGrant: async ({ grantId, ...grant }: { vaultId: string; entryId: string; grantId: string }) => { this.ended.set(grantId, grant); },
    forgetEndedMcpGrants: async (grantIds: readonly string[]) => { for (const grantId of grantIds) this.ended.delete(grantId); },
    localEntryRevision: async (_vaultId: string, entryId: string) => {
      const local = this.localRevisions.get(entryId) ?? (this.entries.has(entryId) ? String(this.entries.get(entryId)!.revision) : null);
      return local !== null && BigInt(local) >= (this.floor.get(entryId) ?? 0n) ? local : null;
    },
    noteEntryRevision: async (_vaultId: string, entryId: string, revision: string) => { this.floor.set(entryId, BigInt(revision)); },
    entryRevisionFloor: async (_vaultId: string, entryId: string) => this.floor.has(entryId) ? String(this.floor.get(entryId)) : null,
    sharedCopyVaults: async () => [{ id: VAULT, name: 'Work', isDefault: true }],
    refreshAfterWrite: async () => [],
    revealMcpServer: async (_vaultId: string, entryId: string) => ({ organizationId: ORG, revision: String(this.entries.get(entryId)!.revision), secret: await this.open(entryId) as McpMemberSecret }),
  };

  constructor(actions: NonNullable<WorkspaceDependencies['actions']>) {
    const client = {
      getVault: async () => this.vaultRow, issueEntryCreationChallenge: async () => randomUUID(), getActiveGrants: async () => this.activeGrants,
      getEntry: async (_token: string, _vaultId: string, entryId: string) => this.replayed.get(entryId) ?? this.detail(entryId),
      resolveWebsiteIcon: async (_token: string, host: string) => this.icon(this.icons.get(host)),
      getCatalogIcon: async (_token: string, assetId: string) => this.icon(assetId),
    };
    const writer = new Protocol2CredentialWriter({ client, session: this.session, keyEpochFloor: new VaultKeyEpochFloor() } as never);
    this.vaults = new McpVaults({ client: client as never, session: this.session, keyEpochFloor: new VaultKeyEpochFloor(), writer, data: this.data });
    this.service = new WorkspaceService({
      session: { getKeys: () => this.unlocked as never, getAccessToken: () => this.session.getAccessToken(), refreshAccessToken: async () => null },
      apiUrl: () => 'https://api.example.test', fetch: this.fetch, actions,
    });
  }

  lock(): void { this.unlocked = null; this.service.lock(); }

  readonly vaultRow = {
    id: VAULT, organizationId: ORG, isDefault: true, memberKeyGeneration: 1,
    currentKeyEpoch: { vaultKeyVersion: 1, vdkVersion: 1, agentMessageKeyVersion: 1, manifestSigningKeyVersion: 1 },
    vaultPrivateKeys: [{ descriptor: { purpose: 4, keyVersion: 1 } }], vaultManifestSigningPublicKey: vaultSigningPublicKeyContract(keys.publication),
    /** Only its descriptor is read here; the projection that opens it is replaced. */
    memberVaultKey: { wrappedVaultKey: { descriptor: { wrappedKeyVersion: 1 } } },
  };
  private icon(assetId: string | undefined) {
    return assetId ? { kind: 'publicAsset', assetId, revision: 1, url: `https://assets.example.test/${assetId}.png` } : null;
  }

  detail(entryId: string) {
    const entry = this.entries.get(entryId);
    if (!entry) throw new Error('entry not found');
    const revision = String(entry.revision);
    return { id: entryId, vaultId: VAULT, organizationId: ORG, currentRevision: revision, currentKeyVersion: Number(entry.revision), memberIndexRevision: revision,
      agentDiscoveryRevisionHighWatermark: revision, ...entry.detail, ...entry.envelopes };
  }

  async open(entryId: string): Promise<MemberSecret> {
    const { entryKey, memberSecret, currentRevision } = this.detail(entryId) as Body;
    return openCurrentMemberSecret(entryKey, memberSecret, keys.vaultKey, { organizationId: ORG, vaultId: VAULT, entryId, revision: currentRevision });
  }

  async addEntry(secret: MemberSecret, entryId: string = randomUUID()): Promise<string> {
    const envelopes = await sealCurrentCanonicalEntry({ organizationId: ORG, vaultId: VAULT, entryId, revision: '1', vaultKeyVersion: 1, vdkVersion: 1, memberKeyGeneration: 1 },
      secret, keys.vaultKey, keys.discoveryKey, 1);
    this.entries.set(entryId, { revision: 1n, detail: { deliveryPolicy: secret.entryType === 'mcp' ? 'callOnly' : 'standard' }, envelopes });
    return entryId;
  }

  /** What every client can read of a server with the Vault key. */
  async read(entryId: string) {
    const secret = await this.open(entryId) as McpMemberSecret;
    const server = this.servers.get(entryId)!;
    const scope = { organizationId: ORG, vaultId: VAULT, entryId };
    const handles = mcpKeyHandles(secret.content);
    const stateKeyVersion = secret.content.stateKey.version;
    return {
      secret,
      policy: openMcpToolPolicy(handles.policyKey, { ...scope, policyRevision: server.policyRevision, stateKeyVersion }, server.policy),
      catalog: openMcpCatalog(handles.catalogKey, { ...scope, catalogRevision: server.catalogRevision }, server.catalog),
      tokens: server.tokenState && secret.content.auth.kind === 'oauth' ? openMcpTokenState(handles.stateKey,
        { ...scope, stateRevision: server.stateRevision!, stateKeyVersion, issuer: secret.content.auth.issuer, serverOrigin: new URL(secret.content.server.url).origin }, server.tokenState) : null,
    };
  }

  /** Gives an Agent access; its first package is never opened, so only its scope is sealed. */
  async addGrant(mcpEntryId: string, { expiresAt = null as string | null } = {}): Promise<StoredGrant> {
    const { content } = await this.open(mcpEntryId) as McpMemberSecret;
    const grantId = randomUUID();
    const agentId = randomUUID();
    const agent = generateAgentKeyPair();
    const grant: StoredGrant = { grantId, agentId, agent, mcpEntryId, packageRevision: 1n, package: null, expiresAt,
      memberScope: sealMcpGrantScope(keys.vaultKey, { organizationId: ORG, vaultId: VAULT, entryId: mcpEntryId, grantId, packageRevision: '1', vaultKeyVersion: 1 }, {
        scope: { kind: 'readOnly' }, expiresAt, stateKeyVersion: content.stateKey.version,
        recipient: { agentId, agentAccessEpoch: 1, agentKeyVersion: 1, keySuiteId: agent.keySuiteId, publicKey: encodeBase64Url(agent.publicKey) },
      }) };
    this.grants.push(grant);
    return grant;
  }

  /** The package as the Agent opens it, against the revisions the API names. */
  async openPackage(grant: StoredGrant) {
    const { content } = await this.open(grant.mcpEntryId) as McpMemberSecret;
    const scope = openMcpGrantScope(keys.vaultKey, { organizationId: ORG, vaultId: VAULT, entryId: grant.mcpEntryId, grantId: grant.grantId,
      packageRevision: String(grant.packageRevision), vaultKeyVersion: 1, stateKeyVersion: content.stateKey.version }, grant.memberScope);
    return { scope, payload: openMcpAccessPackageAsAgent(grant.package as never, grant.agent.privateKey, {
      organizationId: ORG, vaultId: VAULT, mcpEntryId: grant.mcpEntryId, grantId: grant.grantId, agentId: grant.agentId, agentAccessEpoch: 1,
      mcpRevision: String(this.entries.get(grant.mcpEntryId)!.revision), packageRevision: String(grant.packageRevision),
      recipientAgentKeyVersion: 1, vaultSigningPublication: keys.publication,
    }) };
  }

  sent(method: string, suffix: string) { return this.requests.filter(request => request.method === method && request.path.endsWith(suffix)); }

  private readonly fetch = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const path = url.pathname;
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) as Body : undefined;
    this.requests.push({ method, path, body });
    const index = this.scripts.findIndex(script => script.method === method && path.endsWith(script.suffix));
    const script = index < 0 ? undefined : this.scripts.splice(index, 1)[0];
    const replaced = await script?.before?.();
    if (replaced) return replaced;
    try {
      const answer = this.route(method, path, body) ?? {};
      if (script?.loseAnswer) throw new TypeError('Failed to fetch');
      return Response.json(answer);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return Response.json({ code: error.code }, { status: error.status, headers: error.headers });
    }
  }) as typeof fetch;

  /** A server that still lists grants after their revocation, as a stale replica or a hostile server could. */
  listsRevoked = false;

  private route(method: string, path: string, body: Body): unknown {
    const [, revokedId] = /^\/api\/vaults\/[^/]+\/grants\/([^/]+)$/.exec(path) ?? [];
    if (method === 'DELETE' && revokedId) {
      const grant = this.grants.find(candidate => candidate.grantId === revokedId);
      if (!grant) throw new Refusal(404, 'not-found');
      grant.revoked = true;
      this.servers.get(grant.mcpEntryId)!.stateKeyRotationRequired = true;
      return {};
    }
    if (path === '/api/mcp-oauth-client') return { clientMetadataUrl: this.clientMetadataUrl };
    if (path === '/api/mcp-servers') return { hasMore: false, items: [...this.servers].map(([entryId, server]) => ({ vaultId: VAULT, entryId, ...server })) };
    const [, entryId = '', rest = ''] = /^\/api\/vaults\/[^/]+\/(?:mcp-servers|entries)(?:\/([^/]+))?(?:\/(.+))?$/.exec(path) ?? [];
    if (method === 'POST' && !entryId) return this.create(body);
    if (rest === 'mcp-dependents') return { mcpEntryIds: [], grants: this.grants.filter(grant => this.covers(grant, entryId) && (this.listsRevoked || !grant.revoked)).map(grant => ({
      grantId: grant.grantId, agentId: grant.agentId, agentAccessEpoch: 1, recipientKeyVersion: 1, recipientPublicKey: Buffer.from(grant.agent.publicKey).toString('base64'),
      recipientKeySuiteId: grant.agent.keySuiteId, mcpEntryId: grant.mcpEntryId, packageRevision: String(grant.packageRevision), needsRefresh: false, memberScope: grant.memberScope })) };
    if (method === 'PUT' && path.includes('/entries/') && !rest) {
      if (this.servers.has(entryId)) throw new Refusal(409, 'mcp-entry-requires-mcp-endpoint');
      if (!(this.permissions & 8)) throw new Refusal(403, 'forbidden');
      this.applyUpdate(entryId, body);
      return { currentRevision: String(this.entries.get(entryId)!.revision) };
    }
    const server = this.servers.get(entryId);
    if (!server) throw new Refusal(404, 'not-found');
    const [, scopeGrantId] = /^grants\/([^/]+)\/scope$/.exec(rest) ?? [];
    if (method === 'PUT' && scopeGrantId) return this.changeScope(entryId, scopeGrantId, body);
    switch (`${method} ${rest}`) {
      case 'GET ': return server;
      case 'PUT ': return this.update(entryId, server, body);
      case 'POST refresh-lease': return this.takeLease(server, body);
      case 'PUT token-state':
        this.store(server, body, server.stateKeyVersion);
        return { stateRevision: server.stateRevision };
      case 'PUT reconnection':
        this.store(server, body, server.stateKeyVersion);
        Object.assign(server, { connectionState: 'connected', connectionReason: null });
        return { stateRevision: server.stateRevision };
      case 'POST state-key-rotation': return this.rotate(entryId, server, body);
      case 'PUT catalog':
        if (body.expectedCatalogRevision !== server.catalogRevision) throw new Refusal(409, 'mcp-catalog-stale');
        Object.assign(server, { catalog: body.catalog, catalogRevision: String(BigInt(server.catalogRevision) + 1n), proposal: null });
        return {};
      default: throw new Refusal(404, 'not-found');
    }
  }

  /** An access covers its server and the Key that server uses. */
  private covers(grant: StoredGrant, entryId: string): boolean {
    return grant.mcpEntryId === entryId || this.servers.get(grant.mcpEntryId)?.keyEntryId === entryId;
  }

  private changeScope(entryId: string, grantId: string, body: Body): unknown {
    if ((this.permissions & (8 | 32)) !== (8 | 32)) throw new Refusal(403, 'forbidden');
    const grant = this.grants.find(candidate => candidate.grantId === grantId && candidate.mcpEntryId === entryId);
    if (!grant || body.expectedPackageRevision !== String(grant.packageRevision)) throw new Refusal(409, 'mcp-package-stale');
    Object.assign(grant, { packageRevision: grant.packageRevision + 1n, package: body.package, memberScope: body.memberScope });
    return { packageRevision: String(grant.packageRevision) };
  }

  private create(body: Body): unknown {
    const { entry, keyEntry } = body;
    const known = this.creations.get(entry.entryId);
    const answer = { entryId: entry.entryId, entryRevision: '1', keyEntryId: keyEntry?.entryId ?? body.keyEntryId ?? null };
    if (known !== undefined) {
      if (known !== JSON.stringify(body)) throw new Refusal(409, 'entry-exists');
      return answer;
    }
    this.creations.set(entry.entryId, JSON.stringify(body));
    for (const item of [entry, ...(keyEntry ? [keyEntry] : [])]) {
      const { entryId, vaultId: _vaultId, deliveryPolicy, ...envelopes } = item;
      this.entries.set(entryId, { revision: 1n, detail: { deliveryPolicy }, envelopes });
    }
    this.servers.set(entry.entryId, {
      connectionState: 'connected', connectionReason: null, lastRefreshedAt: null, autoApproveToolChanges: true, agentsCanReconnect: true, policyRevision: '1', policy: body.policy,
      catalogRevision: '1', catalog: body.catalog, proposal: null, stateRevision: body.tokenState ? '1' : null, tokenState: body.tokenState ?? null,
      keyEntryId: answer.keyEntryId, stateKeyVersion: 1, stateKeyRotationRequired: false, lease: null,
    });
    return answer;
  }

  private applyUpdate(entryId: string, update: Body, newKey?: Body): void {
    const entry = this.entries.get(entryId)!;
    if (update.baseRevision !== String(entry.revision)) throw new Refusal(409, 'stale-revision');
    // An expired access needs no package, as the backend allows within its tolerance.
    const grants = this.grants.filter(grant => this.covers(grant, entryId) && !grant.revoked && (grant.expiresAt === null || Date.parse(grant.expiresAt) > Date.now()));
    if (grants.length && !(this.permissions & 32)) throw new Refusal(403, 'forbidden');
    const packages = (update.mcpGrantPackages ?? []) as PackageBody[];
    if (JSON.stringify(grants.map(grant => grant.grantId).sort()) !== JSON.stringify(packages.map(item => item.package.grantId).sort())) throw new Refusal(409, 'mcp-grant-refresh-incomplete');
    entry.revision += 1n;
    entry.envelopes = { entryKey: update.newEntryKey, memberSecret: update.memberSecret };
    if (newKey) this.entries.set(newKey.entryId, { revision: 1n, detail: { deliveryPolicy: 'standard' }, envelopes: { entryKey: newKey.entryKey, memberSecret: newKey.memberSecret } });
    for (const grant of grants) {
      const refreshed = packages.find(item => item.package.grantId === grant.grantId)!;
      Object.assign(grant, { packageRevision: grant.packageRevision + 1n, package: refreshed.package, memberScope: refreshed.memberScope });
    }
  }

  private update(entryId: string, server: StoredServer, body: Body): unknown {
    const keyEntryId = body.keyEntry?.entryId ?? body.keyEntryId ?? null;
    if ((keyEntryId === null) !== (server.keyEntryId === null) && !body.resetConnection) throw new Refusal(400, 'mcp-invalid-request');
    this.applyUpdate(entryId, body.update, body.keyEntry);
    server.keyEntryId = keyEntryId;
    if (body.resetConnection) Object.assign(server, { tokenState: null, lastRefreshedAt: null, lease: null,
      ...(keyEntryId ? { connectionState: 'connected' } : { connectionState: 'reconnectRequired', connectionReason: 'configurationChanged' }) });
    return { currentRevision: String(this.entries.get(entryId)!.revision) };
  }

  private takeLease(server: StoredServer, body: Body): unknown {
    const held = server.lease;
    if (held && held.until > this.now() && held.token !== body.leaseToken) throw new Refusal(409, 'mcp-lease-held', { 'Retry-After': '5' });
    if (body.purpose !== 'reconnect' && server.connectionState === 'reconnectRequired') throw new Refusal(409, 'mcp-reconnect-required');
    server.lease = { token: held && held.token === body.leaseToken ? held.token : encodeBase64Url(new Uint8Array(randomBytes(32))), until: this.now() + 60_000 };
    return { leaseToken: server.lease.token, expiresAt: new Date(server.lease.until).toISOString(), stateRevision: server.stateRevision, stateKeyVersion: server.stateKeyVersion, tokenState: server.tokenState };
  }

  private store(server: StoredServer, body: Body, stateKeyVersion: number): void {
    if (server.lease?.token !== body.leaseToken) throw new Refusal(409, 'mcp-lease-lost');
    if (body.expectedStateRevision !== server.stateRevision) throw new Refusal(409, 'mcp-state-stale');
    if (body.tokenState.descriptor.keyVersion !== stateKeyVersion) throw new Refusal(409, 'mcp-state-stale');
    Object.assign(server, { tokenState: body.tokenState, stateRevision: String(BigInt(server.stateRevision ?? '0') + 1n), lastRefreshedAt: new Date(this.now()).toISOString(), lease: null });
  }

  private rotate(entryId: string, server: StoredServer, body: Body): unknown {
    if (body.newStateKeyVersion !== server.stateKeyVersion + 1) throw new Refusal(409, 'mcp-state-stale');
    if (body.expectedPolicyRevision !== server.policyRevision) throw new Refusal(409, 'mcp-policy-stale');
    if (!server.tokenState !== !body.tokenState) throw new Refusal(400, 'mcp-invalid-request');
    const { lastRefreshedAt } = server;
    if (body.tokenState) this.store(server, body, body.newStateKeyVersion);
    this.applyUpdate(entryId, body.update);
    Object.assign(server, { lastRefreshedAt, stateKeyVersion: body.newStateKeyVersion, stateKeyRotationRequired: false, policy: body.policy, policyRevision: String(BigInt(server.policyRevision) + 1n) });
    return {};
  }
}
