/** Reads, creates and updates MCP server Entries: everything that needs the Vault key. Worker only. */
import {
  currentVaultPlaintext, fromBase64, generateMcpKeys, mcpCatalogRef, mcpToolChanged, mcpToolDigest, openCurrentMemberSecret, openMcpGrantScope,
  sealCurrentCanonicalEntry, sealMcpAccessPackage, sealMcpCatalog, sealMcpTokenState, sealMcpToolPolicy, vaultSigningPublication, wipe,
  type McpAccessPackageV1, type McpAuth, type McpCatalogTool, type McpCatalogV1, type McpListedTool, type McpObjectEnvelope, type McpReducedTool, type McpScope,
  type McpTokenStateV1, type SecretKeyHandle,
} from '@palladin/crypto';
import { openMemberVaultProjection } from '../../shared/crypto/member-key';
import type { Protocol2VaultClient } from '../vault/protocol2/client';
import type { EncryptedVaultSummary } from '../vault/protocol2/contracts';
import type { Protocol2CredentialWriter } from '../vault/protocol2/credential-writer';
import type { VaultKeyEpochFloor } from '../vault/protocol2/key-epoch-floor';
import { assertMcpSuccessor } from '../vault/protocol2/mcp-successor';
import type { McpMemberSecret, Protocol2SessionAccessor, Protocol2VaultDataService } from '../vault/protocol2/service';
import { openVaultDiscoveryKey, openVaultManifestSigningKey } from '../vault/protocol2/vault-keys';
import { authenticated } from '../workspace/authenticated';
import { wholeSeconds } from './oauth-client';
import { mcpAuditToolRef, type McpCatalogChanges, type McpServerMaterial } from '../workspace/mcp-server';
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';

type MemberSecret = currentVaultPlaintext.MemberSecretV1;
type EntryDetail = Awaited<ReturnType<Protocol2VaultClient['getEntry']>>;
type VaultIcon = currentVaultPlaintext.PublicAssetVaultIconV1;

export interface McpEntry { detail: EntryDetail; secret: McpMemberSecret }
export interface McpCatalogDraft { protocolVersion: string; tools: McpReducedTool[]; skippedToolCount: number }
export interface McpServerConfig { url: string; host: string; auth: McpAuth; extraHeaders: { name: string; value: string }[] }
/** Undefined keeps the icon, null asks for the one of the service, a string is a glyph or `public-asset:<id>`. */
export type McpIconChoice = string | null | undefined;

interface DependentGrant {
  grantId: string; agentId: string; agentAccessEpoch: number; recipientKeyVersion: number; recipientPublicKey: string; recipientKeySuiteId: string;
  mcpEntryId: string; packageRevision: string; memberScope: McpObjectEnvelope;
}
interface GrantPackage { package: McpAccessPackageV1; memberScope: McpObjectEnvelope }

const REMOVED_TOOLS_KEPT = 500;
const next = (revision: string): string => (BigInt(revision) + 1n).toString();
export const mcpServerPath = (vaultId: string, entryId: string): string => `/api/vaults/${vaultId}/mcp-servers/${entryId}`;

export interface McpVaultDeps {
  client: Pick<Protocol2VaultClient, 'getVault' | 'getEntry' | 'issueEntryCreationChallenge' | 'getCatalogIcon' | 'resolveWebsiteIcon'>;
  session: Protocol2SessionAccessor;
  keyEpochFloor: VaultKeyEpochFloor;
  writer: Pick<Protocol2CredentialWriter, 'prepareEntryUpdate'>;
  data: Pick<Protocol2VaultDataService, 'localEntryRevision' | 'entryRevisionFloor' | 'noteEntryRevision' | 'refreshAfterWrite' | 'endedMcpGrants'>;
}

export class McpVaults {
  constructor(private readonly deps: McpVaultDeps) {}

  /**
   * Opens the Vault for one write and frees its keys afterwards. `unattended` work signs nothing that differs from
   * the local copy; a member's action may first bring that copy up to date.
   */
  async open<T>(vaultId: string, operation: WorkspaceOperation, use: (vault: McpVault) => Promise<T>, { unattended = false } = {}): Promise<T> {
    const { session, client, keyEpochFloor } = this.deps;
    const memberKey = session.getMemberKey();
    const userId = await session.getUserId();
    operation.assertCurrent();
    if (!memberKey || !userId) throw new WorkspaceError('locked');
    const vault = await authenticated(session, operation, token => client.getVault(token, vaultId, operation.signal));
    const { vaultKey } = await keyEpochFloor.openForWrite(userId, vault, () => openMemberVaultProjection(vault, memberKey, userId));
    let discoveryKey: SecretKeyHandle | undefined;
    try {
      operation.assertCurrent();
      discoveryKey = openVaultDiscoveryKey(vault, vaultKey);
      return await use(new McpVault(this.deps, vault, vaultKey, discoveryKey, operation, () => {
        operation.assertCurrent();
        keyEpochFloor.assertCurrent(userId, vault);
      }, unattended));
    } finally {
      discoveryKey?.free();
      vaultKey.free();
    }
  }

  /** The icon of a service, as for a Credential; the address is not sent, only its host. */
  websiteIcon(host: string, operation: WorkspaceOperation): Promise<VaultIcon | null> {
    return authenticated(this.deps.session, operation, token => this.deps.client.resolveWebsiteIcon(token, host));
  }
}

export class McpVault {
  constructor(
    private readonly deps: McpVaultDeps,
    private readonly vault: EncryptedVaultSummary,
    private readonly vaultKey: SecretKeyHandle,
    private readonly discoveryKey: SecretKeyHandle,
    private readonly operation: WorkspaceOperation,
    readonly assertCurrent: () => void,
    private readonly unattended: boolean,
  ) {}

  scope(entryId: string) { return { organizationId: this.vault.organizationId, vaultId: this.vault.id, entryId }; }

  async readServer(entryId: string): Promise<McpEntry> {
    const { detail, secret } = await this.read(entryId);
    if (secret.entryType !== 'mcp') throw new WorkspaceError('invalid');
    return { detail, secret };
  }

  /** An edit applies to the revision on the member's screen and to nothing newer. */
  async readShownServer(entryId: string, revision: string): Promise<McpEntry> {
    const current = await this.readServer(entryId);
    if (current.detail.currentRevision !== revision) throw new WorkspaceError('conflict');
    return current;
  }

  async readKey(entryId: string): Promise<{ revision: string; secret: Extract<MemberSecret, { entryType: 'key' }> }> {
    const { detail, secret } = await this.read(entryId);
    if (secret.entryType !== 'key') throw new WorkspaceError('invalid');
    return { revision: detail.currentRevision, secret };
  }

  /** Any Entry at the revision this device verified. */
  async read(entryId: string): Promise<{ detail: EntryDetail; secret: MemberSecret }> {
    const detail = await authenticated(this.deps.session, this.operation, token => this.deps.client.getEntry(token, this.vault.id, entryId, this.operation.signal));
    if (detail.vaultId !== this.vault.id || detail.id !== entryId || detail.organizationId !== this.vault.organizationId) throw new WorkspaceError('invalid');
    await this.assertRevision(entryId, detail.currentRevision);
    const secret = await openCurrentMemberSecret(detail.entryKey, detail.memberSecret, this.vaultKey, { ...this.scope(entryId), revision: detail.currentRevision });
    return { detail, secret };
  }

  /** The verified local copy says which revision is current, never the answer that brings it. */
  private async assertRevision(entryId: string, claimed: string): Promise<void> {
    const isCurrent = async () => {
      const local = await this.deps.data.localEntryRevision(this.vault.id, entryId);
      this.operation.assertCurrent();
      return local === claimed;
    };
    if (await isCurrent()) return;
    if (!this.unattended) await this.deps.data.refreshAfterWrite();
    if (this.unattended || !await isCurrent()) throw await this.olderThanSeen(entryId, claimed) ? new WorkspaceError('older-data') : new WorkspaceError('conflict');
  }

  private async olderThanSeen(entryId: string, claimed: string): Promise<boolean> {
    const floor = await this.deps.data.entryRevisionFloor(this.vault.id, entryId);
    return floor !== null && BigInt(claimed) < BigInt(floor);
  }

  /** The replaced revision must not come back. */
  noteSaved({ detail }: Pick<McpEntry, 'detail'>): Promise<void> { return this.deps.data.noteEntryRevision(this.vault.id, detail.id, next(detail.currentRevision)); }

  newEntryId(): Promise<string> {
    return authenticated(this.deps.session, this.operation, token => this.deps.client.issueEntryCreationChallenge(token, this.vault.id, this.operation.signal));
  }

  /** The body of a `CreateEntryRequest`. */
  async sealNew(entryId: string, secret: MemberSecret): Promise<object> {
    this.assertCurrent();
    const { currentKeyEpoch, memberKeyGeneration } = this.vault;
    return {
      vaultId: this.vault.id, entryId, deliveryPolicy: secret.entryType === 'mcp' ? 'callOnly' : 'standard',
      ...await sealCurrentCanonicalEntry({ ...this.scope(entryId), revision: '1', vaultKeyVersion: currentKeyEpoch.vaultKeyVersion,
        vdkVersion: currentKeyEpoch.vdkVersion, memberKeyGeneration }, secret, this.vaultKey, this.discoveryKey, 1),
    };
  }

  /** The body of an `UpdateEntryRequest` with a fresh package for every Agent that has access. */
  async sealUpdate(current: McpEntry, secret: McpMemberSecret, newKey?: { entryId: string; secret: MemberSecret }): Promise<object> {
    assertSuccessor(current.secret, secret);
    const update = await this.deps.writer.prepareEntryUpdate(
      this.vault, current.detail, current.secret, secret, this.vaultKey, this.discoveryKey, this.assertCurrent);
    return { ...update, mcpGrantPackages: await this.sealPackages(current, secret, newKey) };
  }

  /**
   * The body of an `UpdateEntryRequest` for an Entry that is not a server. Every grant of the Entry is wrapped again;
   * a Key also brings a fresh package for every Agent of the servers that use it.
   */
  async sealEntryUpdate(detail: EntryDetail, previous: MemberSecret, secret: MemberSecret): Promise<object> {
    const update = await this.deps.writer.prepareEntryUpdate(this.vault, detail, previous, secret, this.vaultKey, this.discoveryKey, this.assertCurrent);
    if (secret.entryType !== 'key') return update;
    const key = { entryId: detail.id, revision: next(detail.currentRevision), secret };
    const grants = await this.dependents(detail.id);
    const mcpGrantPackages: GrantPackage[] = [];
    for (const serverId of new Set(grants.map(grant => grant.mcpEntryId))) {
      const server = await this.readServer(serverId);
      const { auth } = server.secret.content;
      if (auth.kind !== 'header' || auth.keyEntryId !== detail.id) throw new WorkspaceError('invalid');
      mcpGrantPackages.push(...await this.withPackageInput(server, server.secret, server.detail.currentRevision, key, (input, copy) =>
        grants.filter(grant => grant.mcpEntryId === serverId).flatMap(grant => sealPackage(grant, { ...input(grant), basis: { ...copy(grant), kind: 'openedScope' } }))));
    }
    return { ...update, mcpGrantPackages };
  }

  private async sealPackages(current: McpEntry, secret: McpMemberSecret, newKey?: { entryId: string; secret: MemberSecret }): Promise<GrantPackage[]> {
    const grants = await this.dependents(current.detail.id);
    if (grants.length === 0) return [];
    // The copies were made under the replaced keys; the core checks that this secret follows it by one rotation.
    const previous = secret.content.stateKey.version === current.secret.content.stateKey.version ? null : currentVaultPlaintext.encodeMemberSecret(current.secret);
    try {
      return await this.withPackageInput(current, secret, next(current.detail.currentRevision), newKey && { ...newKey, revision: '1' }, (input, copy) =>
        grants.flatMap(grant => sealPackage(grant, {
          ...input(grant), basis: previous ? { ...copy(grant), kind: 'rotatedScope', previous } : { ...copy(grant), kind: 'openedScope' },
        })));
    } finally {
      if (previous) wipe(previous);
    }
  }

  /** The tool scope of one active access, as the members' copy at its current package revision says. */
  async grantScope(current: McpEntry, grantId: string): Promise<McpScope> {
    const grant = await this.dependent(current.detail.id, grantId);
    const { kind, ...rest } = openMcpGrantScope(this.vaultKey, { ...this.scope(current.detail.id), grantId, packageRevision: grant.packageRevision,
      vaultKeyVersion: this.ownVaultKeyVersion(), stateKeyVersion: current.secret.content.stateKey.version }, grant.memberScope);
    return ('tools' in rest ? { kind, tools: rest.tools } : { kind }) as McpScope;
  }

  /** The body of a scope change: a member's decision, sealed from the copy at the package revision the API names now. */
  async sealScopeChange(current: McpEntry, grantId: string, scope: McpScope): Promise<object> {
    const grant = await this.dependent(current.detail.id, grantId);
    return this.withPackageInput(current, current.secret, current.detail.currentRevision, undefined, (input, copy) => {
      try {
        const sealed = sealMcpAccessPackage({ ...input(grant), basis: { ...copy(grant), kind: 'scopeChange', scope } });
        return { expectedPackageRevision: grant.packageRevision, package: sealed.package, memberScope: sealed.memberScope! };
      } catch (error) {
        if (String(error).includes('mcp-grant-expired')) throw new WorkspaceError('conflict');
        throw recipientChanged(error, grant);
      }
    });
  }

  /** The version in the descriptor of this member's own Vault key envelope, which opened the key; never one named next to a copy. */
  private ownVaultKeyVersion(): number {
    return this.vault.memberVaultKey.wrappedVaultKey.descriptor.wrappedKeyVersion;
  }

  private async dependents(entryId: string): Promise<DependentGrant[]> {
    const { grants } = await this.operation.request(`/api/vaults/${this.vault.id}/entries/${entryId}/mcp-dependents`, 'GET') as { grants: DependentGrant[] };
    // A grant revoked here gets nothing, whatever the server lists, until this device rotated the keys without it.
    const servers = new Set(grants.map(grant => grant.mcpEntryId));
    const ended = new Set((await Promise.all([...servers].map(id => this.deps.data.endedMcpGrants(this.vault.id, id)))).flat());
    return grants.filter(grant => !ended.has(grant.grantId));
  }

  private async dependent(entryId: string, grantId: string): Promise<DependentGrant> {
    const grant = (await this.dependents(entryId)).find(candidate => candidate.grantId === grantId && candidate.mcpEntryId === entryId);
    // Only an active access has a members' copy to change.
    if (!grant) throw new WorkspaceError('conflict');
    return grant;
  }

  /** What every package of `secret` at `mcpRevision` shares, with the keys freed and the plaintext wiped afterwards. */
  private async withPackageInput<T>(
    current: McpEntry, secret: McpMemberSecret, mcpRevision: string, changedKey: { entryId: string; revision: string; secret: MemberSecret } | undefined,
    use: (input: (grant: DependentGrant) => Omit<Parameters<typeof sealMcpAccessPackage>[0], 'basis'>,
      copy: (grant: DependentGrant) => { copy: McpObjectEnvelope; vaultKey: SecretKeyHandle; vaultKeyVersion: number; now: string }) => T,
  ): Promise<T> {
    const { auth } = secret.content;
    const key = auth.kind !== 'header' ? null : changedKey?.entryId === auth.keyEntryId
      ? changedKey : { entryId: auth.keyEntryId, ...await this.readKey(auth.keyEntryId) };
    const signing = this.vault.vaultPrivateKeys.find(envelope => envelope.descriptor.purpose === 4);
    if (!signing || signing.descriptor.keyVersion !== this.vault.currentKeyEpoch.manifestSigningKeyVersion) throw new WorkspaceError('invalid');
    const scope = this.scope(current.detail.id);
    const signingKey = openVaultManifestSigningKey(this.vault, signing, this.vaultKey);
    const encoded = [secret, ...(key ? [key.secret] : [])].map(value => currentVaultPlaintext.encodeMemberSecret(value));
    const vaultKeyVersion = this.ownVaultKeyVersion();
    const now = wholeSeconds(Date.now());
    try {
      return use(grant => ({
        ...scope, grantId: grant.grantId, packageRevision: next(grant.packageRevision), agentId: grant.agentId, agentAccessEpoch: grant.agentAccessEpoch,
        mcpRevision, encodedMemberSecret: encoded[0]!,
        ...(key ? { keyEntry: { entryId: key.entryId, entryRevision: key.revision, encodedMemberSecret: encoded[1]! } } : {}),
        recipientAgentKey: { keySuiteId: grant.recipientKeySuiteId, keyVersion: grant.recipientKeyVersion, publicKey: fromBase64(grant.recipientPublicKey) },
        vaultSigningPublication: vaultSigningPublication(this.vault.vaultManifestSigningPublicKey), vaultSigningPrivateKey: signingKey,
      // The core opens the encrypted copy itself and refuses an Agent, epoch or key other than the one a member gave access to.
      }), grant => ({ copy: grant.memberScope, vaultKey: this.vaultKey, vaultKeyVersion, now }));
    } finally {
      for (const bytes of encoded) wipe(bytes);
      signingKey.free();
    }
  }

  async chooseIcon(choice: McpIconChoice, host: string | null, current?: { icon: MemberSecret['icon']; host: string | null }): Promise<{ icon: MemberSecret['icon'] }> {
    const { client, session } = this.deps;
    // An icon is decoration: a failed lookup leaves the server glyph.
    const website = async (name: string | null) => name === null ? null : authenticated(session, this.operation, token => client.resolveWebsiteIcon(token, name))
      .catch(() => { this.operation.assertCurrent(); return null; });
    if (choice === undefined && current) {
      const { icon } = current;
      // An icon that came from the old host follows the address; one the member chose stays.
      const automatic = current.host !== host && (icon === null || (icon.kind === 'publicAsset' && (await website(current.host))?.assetId === icon.assetId));
      return { icon: automatic ? await website(host) : icon };
    }
    if (choice === undefined || choice === null) return { icon: await website(host) };
    if (!choice.startsWith('public-asset:')) return { icon: { kind: 'glyph', value: choice } };
    const assetId = choice.slice('public-asset:'.length).split('|')[0]!;
    return { icon: await authenticated(session, this.operation, token => client.getCatalogIcon(token, assetId)) };
  }
}

/** An expired access gets nothing new. */
function sealPackage(grant: DependentGrant, input: Parameters<typeof sealMcpAccessPackage>[0]): GrantPackage[] {
  try {
    const sealed = sealMcpAccessPackage(input);
    return [{ package: sealed.package, memberScope: sealed.memberScope! }];
  } catch (error) {
    if (String(error).includes('mcp-grant-expired')) return [];
    throw recipientChanged(error, grant);
  }
}

/** {@link assertMcpSuccessor} with the answer a member sees. */
export function assertSuccessor(previous: McpMemberSecret, next: McpMemberSecret): void {
  try { assertMcpSuccessor(previous, next); } catch { throw new WorkspaceError('invalid'); }
}

export function newKeySecret(label: string, value: string): MemberSecret {
  const name = label.trim().normalize('NFC');
  return {
    schema: 'palladin.member-secret.v1', entryType: 'key', memberLabel: name, agentLabel: null, discoverable: false, description: null, icon: null, color: null,
    agentFieldAccess: { memberLabel: 'never', agentLabel: 'never', description: 'never', icon: 'never', color: 'never', entryType: 'never', 'key.value': 'never', notes: 'never' },
    content: { value, notes: null, customFields: [] },
  };
}

/** A new server with fresh state, catalog and policy keys. */
export function newServerSecret(label: string, config: McpServerConfig, icon: MemberSecret['icon'], color: string | null): McpMemberSecret {
  const name = label.trim().normalize('NFC');
  return {
    schema: 'palladin.member-secret.v1', entryType: 'mcp', memberLabel: name, agentLabel: name, discoverable: true, description: null, icon, color,
    agentFieldAccess: {
      memberLabel: 'never', agentLabel: 'discovery', description: 'never', icon: 'never', color: 'never', entryType: 'discovery', notes: 'never',
      'mcp.host': 'discovery', 'mcp.authKind': 'discovery', 'mcp.catalogKey': 'discovery', 'mcp.connection': 'onGrantRuntime',
    },
    content: {
      server: { url: config.url, host: config.host }, auth: config.auth, extraHeaders: config.extraHeaders, ...generateMcpKeys(),
      signInEntryId: null, notes: null, customFields: [],
    },
  };
}

/** The first policy, catalog and token state of a new server, all at revision 1. */
export function sealFirstObjects({ keys, scope, stateKeyVersion }: McpServerMaterial, draft: McpCatalogDraft, tokens: McpTokenStateV1 | null): object {
  const tools = draft.tools.map((tool): McpCatalogTool => ({ ...tool, toolDigest: mcpToolDigest(keys.catalogKey, scope, tool), change: null }));
  const catalogRef = mcpCatalogRef(keys.catalogKey, scope, tools);
  return {
    catalogRef,
    catalog: sealMcpCatalog(keys.catalogKey, { ...scope, catalogRevision: '1' }, {
      schema: 'palladin.mcp-catalog.v1', catalogRef, protocolVersion: draft.protocolVersion, tools, skippedToolCount: draft.skippedToolCount, removedTools: [],
    }),
    policy: sealMcpToolPolicy(keys.policyKey, { ...scope, policyRevision: '1', stateKeyVersion }, {
      schema: 'palladin.mcp-tool-policy.v1', autoApproveToolChanges: true, agentsCanReconnect: true, approvedCatalogRef: null, approvedToolsDigest: null, classifications: [],
    }),
    ...(tokens ? { tokenState: sealMcpTokenState(keys.stateKey, { ...scope, stateRevision: '1', stateKeyVersion }, tokens) } : {}),
  };
}

/** The catalog that follows `stored` after the member connected the server again, with its changes for the audit log. */
export function sealNextCatalog(
  material: McpServerMaterial, stored: McpCatalogV1, catalogRevision: string, draft: McpCatalogDraft, listed: readonly McpListedTool[], at: string,
): { catalogRef: string; catalog: McpObjectEnvelope; changes: McpCatalogChanges } {
  const { keys, scope } = material;
  const before = new Map(stored.tools.map(tool => [tool.name, tool]));
  const full = new Map(listed.map(tool => [tool.name, tool]));
  const changes: McpCatalogChanges = { added: [], changed: [], removed: [] };
  const tools = draft.tools.map((tool): McpCatalogTool => {
    const known = before.get(tool.name);
    before.delete(tool.name);
    const kind = !known ? 'added' as const : mcpToolChanged(known, full.get(tool.name)!) ? 'changed' as const : null;
    if (kind) changes[kind].push(mcpAuditToolRef(material, tool.name));
    return { ...tool, toolDigest: mcpToolDigest(keys.catalogKey, scope, tool), change: kind ? { kind, at } : known!.change };
  });
  const removed = [...before.keys()];
  for (const name of removed) changes.removed.push(mcpAuditToolRef(material, name));
  const catalogRef = mcpCatalogRef(keys.catalogKey, scope, tools);
  return {
    catalogRef, changes,
    catalog: sealMcpCatalog(keys.catalogKey, { ...scope, catalogRevision: next(catalogRevision) }, {
      schema: 'palladin.mcp-catalog.v1', catalogRef, protocolVersion: draft.protocolVersion, tools, skippedToolCount: draft.skippedToolCount,
      removedTools: [...removed.map(name => ({ name, at })), ...stored.removedTools.filter(({ name }) => !full.has(name))].slice(0, REMOVED_TOOLS_KEPT),
    }),
  };
}

function recipientChanged(error: unknown, grant: DependentGrant): unknown {
  return String(error).includes('mcp-recipient-changed') ? new WorkspaceError('recipient-changed', undefined, undefined, undefined, grant.agentId) : error;
}
