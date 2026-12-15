import {
  AgentSubmissionCryptoError,
  buildCanonicalGrantEnvelopeV3,
  KEY_WRAPPER_SUITE,
  listGrantableFields,
  openCurrentMemberSecret,
  openOwnApproverKeys,
  openSubmissionAsApprover,
  sealCurrentCanonicalEntry,
  wipeApproverKeys,
  type ApproverKeyWrap,
  type currentVaultPlaintext,
  type OrganizationApproverManifest,
  type SecretKeyHandle,
  type SigningKeyPublication,
} from '@palladin/crypto';
import type { SubmissionFieldView, SubmissionReview, WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { OrgGrant, Page } from '../../shared/workspace/contracts';
import { openMemberVaultProjection, type MemberKey } from '../../shared/crypto/member-key';
import type { Protocol2CredentialWriter } from '../vault/protocol2/credential-writer';
import type { Protocol2VaultClient } from '../vault/protocol2/client';
import type { EncryptedVaultSummary } from '../vault/protocol2/contracts';
import type { VaultKeyEpochFloor } from '../vault/protocol2/key-epoch-floor';
import type { Protocol2SessionAccessor, Protocol2VaultDataService } from '../vault/protocol2/service';
import { openVaultDiscoveryKey } from '../vault/protocol2/vault-keys';
import { VaultClientError } from '../vault/transport';
import { WorkspaceError, type WorkspaceOperation } from './service';
import {
  mergeSubmissionUpdate,
  newEntrySecretFromSubmission,
  submissionCanCreateEntry,
  submissionEntryTypeName,
  submissionReplacesSecret,
  urlCredentialHost,
  type AgentSubmissionPayload,
} from './submission-secret';

type MemberSecretV1 = currentVaultPlaintext.MemberSecretV1;
type SubmissionCommand = Extract<WorkspaceCommand, {
  type: 'workspace/review-submission' | 'workspace/submission-field' | 'workspace/approve-submission' | 'workspace/deny-submission' | 'workspace/restore-submission';
}>;

interface SubmissionTarget {
  kind: string;
  suggestedVaultId?: string;
  vaultId?: string;
  entryId?: string;
  expectedEntryRevision?: string;
}

interface SubmissionDetailResponse {
  submission: { submissionId: string; agentId: string; entryType: number; target: SubmissionTarget };
  agentSigningKey: SigningKeyPublication;
}

interface ApproverKeysResponse {
  status: string;
  manifest: OrganizationApproverManifest | null;
  myWraps: ApproverKeyWrap[] | null;
}

interface AgentRecipient {
  agentId: string;
  status?: string;
  publicKey: string | null;
  keySuiteId: string | null;
  recipientKeyVersion: number;
}

interface OpenedSubmission {
  agentId: string;
  target: SubmissionTarget;
  payload: AgentSubmissionPayload;
}

/** Plaintext stays only in this worker and only for a short review; lock clears it. */
const REVIEW_TTL_MS = 10 * 60_000;
const MAX_CACHED_REVIEWS = 20;
const GRANT_METHOD_INJECT = 4;

export interface SubmissionActionsDeps {
  client: Pick<Protocol2VaultClient, 'listVaults' | 'getVault' | 'getEntry' | 'issueEntryCreationChallenge' | 'resolveWebsiteIcon'>;
  session: Protocol2SessionAccessor;
  keyEpochFloor: VaultKeyEpochFloor;
  writer: Pick<Protocol2CredentialWriter, 'prepareEntryUpdate'>;
  data: Pick<Protocol2VaultDataService, 'refreshAfterWrite'>;
  randomUUID(): string;
}

export class SubmissionActions {
  private readonly reviews = new Map<string, { opened: OpenedSubmission; memberKey: MemberKey; expires: number }>();
  /** Bumped on lock and per submission on each decision, so a review still in flight never re-caches plaintext. */
  private generation = 0;
  private readonly decisions = new Map<string, number>();

  constructor(private readonly deps: SubmissionActionsDeps) {}

  clear(): void {
    this.generation++;
    this.decisions.clear();
    this.reviews.clear();
  }

  private cacheVersion(submissionId: string): string {
    return `${this.generation}:${this.decisions.get(submissionId) ?? 0}`;
  }

  private decided(submissionId: string): void {
    this.decisions.set(submissionId, (this.decisions.get(submissionId) ?? 0) + 1);
    this.reviews.delete(submissionId);
  }

  async handle(command: WorkspaceCommand, operation: WorkspaceOperation): Promise<WorkspaceReply | null> {
    if (!isSubmissionCommand(command)) return null;
    try {
      return await this.execute(command, operation);
    } catch (error) {
      if (error instanceof AgentSubmissionCryptoError) {
        throw new WorkspaceError(error.code === 'secret-not-nfc' ? 'secret-not-nfc'
          : error.code === 'entry-type-mismatch' ? 'type-mismatch' : 'unverified');
      }
      throw error;
    }
  }

  private async execute(command: SubmissionCommand, operation: WorkspaceOperation): Promise<WorkspaceReply> {
    switch (command.type) {
      case 'workspace/review-submission':
        return { ok: true, data: await this.review(command.submissionId, operation) };
      case 'workspace/submission-field':
        return { ok: true, data: { value: this.field(command.submissionId, command.fieldId) } };
      case 'workspace/approve-submission':
        return { ok: true, data: await this.approve(command, operation) };
      case 'workspace/deny-submission':
      case 'workspace/restore-submission':
        // Route-only FastEndpoints mutations need a JSON body to avoid HTTP 415.
        await operation.request(`/api/submissions/${command.submissionId}/${command.type === 'workspace/deny-submission' ? 'deny' : 'restore'}`, 'POST', {});
        this.decided(command.submissionId);
        return { ok: true, data: null };
    }
  }

  private async review(submissionId: string, operation: WorkspaceOperation): Promise<SubmissionReview> {
    const version = this.cacheVersion(submissionId);
    const opened = await this.open(submissionId, operation);
    const { payload, target } = opened;
    const host = urlHost(payload.content.url);
    const icon = host ? await this.withAuth(operation, token => this.deps.client.resolveWebsiteIcon(token, host)).catch(() => null) : null;
    const vaults = await this.vaults(operation);
    operation.assertCurrent();
    if (this.cacheVersion(submissionId) !== version) throw new WorkspaceError('submission-decided');
    this.remember(submissionId, opened);
    const content = payload.content;
    return {
      kind: target.kind === 'update' ? 'update' : 'new',
      entryType: submissionEntryTypeName(payload.identity.entryType) === 'key' ? 'key' : 'credential',
      label: payload.label ?? null,
      description: payload.description ?? null,
      icon: icon ? `public-asset:${icon.assetId}` : null,
      content: {
        username: content.username ?? null,
        url: content.url ?? null,
        urlDomain: urlCredentialHost(content.url),
        notes: content.notes ?? null,
        hasPassword: content.password !== undefined,
        hasValue: content.value !== undefined,
        customFields: (content.customFields ?? []).map((field): SubmissionFieldView => ({
          id: field.id,
          label: field.label ?? null,
          type: field.type,
          value: field.type === 'text' || field.type === 'multiline' ? field.value : null,
        })),
      },
      target: { vaultId: target.vaultId ?? null, entryId: target.entryId ?? null, suggestedVaultId: target.suggestedVaultId ?? null },
      vaults,
      canCreate: submissionCanCreateEntry(payload),
      replacesSecret: target.kind === 'update' && submissionReplacesSecret(payload),
    };
  }

  /** Vaults this member can open, with their decrypted names, as new-Entry destinations. */
  private async vaults(operation: WorkspaceOperation): Promise<{ id: string; name: string }[]> {
    const { memberKey, userId } = await this.authority(operation);
    const listed = await this.withAuth(operation, token => this.deps.client.listVaults(token, operation.signal));
    const vaults: { id: string; name: string }[] = [];
    for (const item of listed) {
      const vault = await this.withAuth(operation, token => this.deps.client.getVault(token, item.id, operation.signal));
      if (vault.id !== item.id) continue;
      const opened = await this.deps.keyEpochFloor.observe(userId, vault, () => openMemberVaultProjection(vault, memberKey, userId))
        .catch(() => null);
      if (!opened) continue;
      opened.vaultKey.free();
      vaults.push({ id: vault.id, name: opened.metadata.name });
    }
    return vaults;
  }

  /** Reveals one concealed value of a submission this unlocked session already verified. */
  private field(submissionId: string, fieldId: string): string {
    const cached = this.reviews.get(submissionId);
    if (!cached || cached.expires <= Date.now() || cached.memberKey !== this.deps.session.getMemberKey()) {
      this.reviews.delete(submissionId);
      throw new WorkspaceError('locked');
    }
    const content = cached.opened.payload.content;
    if (fieldId === 'password' && content.password !== undefined) return content.password;
    if (fieldId === 'value' && content.value !== undefined) return content.value;
    const custom = content.customFields?.find(field => field.id === fieldId);
    if (custom?.type === 'concealed') return custom.value;
    if (custom?.type === 'totp') return custom.value.secret;
    throw new WorkspaceError('invalid');
  }

  private remember(submissionId: string, opened: OpenedSubmission): void {
    const memberKey = this.deps.session.getMemberKey();
    if (!memberKey) return;
    this.reviews.delete(submissionId);
    while (this.reviews.size >= MAX_CACHED_REVIEWS) this.reviews.delete(this.reviews.keys().next().value!);
    this.reviews.set(submissionId, { opened, memberKey, expires: Date.now() + REVIEW_TTL_MS });
  }

  /**
   * Verifies and decrypts one pending submission. Authority independent of the
   * submission: the JWT organization, this session's principal and Member key,
   * and the Agent named by the pending submission list.
   */
  private async open(submissionId: string, operation: WorkspaceOperation): Promise<OpenedSubmission> {
    const { memberKey, userId, organizationId } = await this.authority(operation);
    const [pending, detail, approverKeys] = await Promise.all([
      operation.request('/api/submissions?state=pending', 'GET') as Promise<{ items: { submissionId: string; agentId: string }[] }>,
      operation.request(`/api/submissions/${submissionId}`, 'GET') as Promise<SubmissionDetailResponse>,
      operation.request('/api/approver-keys', 'GET') as Promise<ApproverKeysResponse>,
    ]);
    const listed = pending.items.find(item => item.submissionId === submissionId);
    if (!listed) throw new WorkspaceError('submission-decided');
    if (approverKeys.status !== 'ready' || !approverKeys.manifest || approverKeys.myWraps?.length !== 2)
      throw new WorkspaceError('approver-keys');
    const keys = await openOwnApproverKeys(approverKeys.manifest, approverKeys.myWraps, {
      organizationId, memberId: userId, memberKeyVersion: memberKey.memberKeyVersion,
      memberKey: { keySuiteId: KEY_WRAPPER_SUITE.active, privateKey: memberKey.privateKey },
    }).catch(() => { throw new WorkspaceError('approver-keys'); });
    try {
      operation.assertCurrent();
      const payload = await openSubmissionAsApprover(detail.submission, {
        organizationId, submissionId, agentId: listed.agentId,
        agentSigningKey: detail.agentSigningKey, approverKeys: keys,
      });
      operation.assertCurrent();
      // The core verified the signature over the target and checked the payload against the submission contract.
      return { agentId: listed.agentId, target: detail.submission.target, payload: payload as unknown as AgentSubmissionPayload };
    } finally {
      wipeApproverKeys(keys);
    }
  }

  private async approve(
    command: Extract<SubmissionCommand, { type: 'workspace/approve-submission' }>,
    operation: WorkspaceOperation,
  ): Promise<{ vaultId: string; entryId: string }> {
    // A decision always re-verifies the current server state instead of trusting the review cache.
    // The verified review stays revealable after a failed attempt, e.g. for "Save as new entry".
    const opened = await this.open(command.submissionId, operation);
    const { memberKey, userId, organizationId } = await this.authority(operation);
    const target = opened.target;
    const vaultId = command.mode === 'new' ? command.vaultId : target.vaultId;
    if (command.mode === 'update' && (target.kind !== 'update' || !target.vaultId || !target.entryId || !target.expectedEntryRevision))
      throw new WorkspaceError('invalid');
    if (command.mode === 'new' && !submissionCanCreateEntry(opened.payload)) throw new WorkspaceError('invalid');
    const vault = await this.withAuth(operation, token => this.deps.client.getVault(token, vaultId!, operation.signal));
    // The selected or signed Vault and the JWT organization are the authority for the Vault response.
    if (vault.id !== vaultId || vault.organizationId !== organizationId) throw new WorkspaceError('invalid');
    const open = () => openMemberVaultProjection(vault, memberKey, userId);
    const opener = await this.deps.keyEpochFloor.openForWrite(userId, vault, open);
    let discoveryKey: SecretKeyHandle | undefined;
    const assertEpoch = () => { operation.assertCurrent(); this.deps.keyEpochFloor.assertCurrent(userId, vault); };
    try {
      discoveryKey = openVaultDiscoveryKey(vault, opener.vaultKey);
      const result = command.mode === 'new'
        ? await this.approveAsNew(command.submissionId, opened, command.label, vault, opener.vaultKey, discoveryKey, assertEpoch, operation)
        : await this.approveAsUpdate(command.submissionId, opened, vault, opener.vaultKey, discoveryKey, assertEpoch, operation);
      this.decided(command.submissionId);
      void this.deps.data.refreshAfterWrite().catch(() => undefined);
      return result;
    } finally {
      opener.vaultKey.free();
      discoveryKey?.free();
    }
  }

  private async approveAsNew(
    submissionId: string, opened: OpenedSubmission, label: string, vault: EncryptedVaultSummary, vaultKey: SecretKeyHandle,
    discoveryKey: SecretKeyHandle, assertEpoch: () => void, operation: WorkspaceOperation,
  ): Promise<{ vaultId: string; entryId: string }> {
    const host = urlHost(opened.payload.content.url);
    const [entryId, icon] = await Promise.all([
      this.withAuth(operation, token => this.deps.client.issueEntryCreationChallenge(token, vault.id, operation.signal)),
      host ? this.withAuth(operation, token => this.deps.client.resolveWebsiteIcon(token, host)).catch(() => null) : null,
    ]);
    const draft = newEntrySecretFromSubmission(opened.payload, label);
    const secret: MemberSecretV1 = icon ? { ...draft, icon } : draft;
    assertEpoch();
    const material = await sealCurrentCanonicalEntry({ organizationId: vault.organizationId, vaultId: vault.id,
      entryId, revision: '1', vaultKeyVersion: vault.currentKeyEpoch.vaultKeyVersion,
      vdkVersion: vault.currentKeyEpoch.vdkVersion, memberKeyGeneration: vault.memberKeyGeneration,
    }, secret, vaultKey, discoveryKey, 1);
    const grant = await this.defaultGrant(opened.agentId, secret, { vault, entryId, entryRevision: '1' }, operation);
    await operation.request(`/api/submissions/${submissionId}/approve-new`, 'POST', {
      submissionId, vaultId: vault.id,
      entry: { vaultId: vault.id, entryId, deliveryPolicy: 'standard', ...material },
      ...(grant ? { grant } : {}),
    }, assertEpoch);
    return { vaultId: vault.id, entryId };
  }

  private async approveAsUpdate(
    submissionId: string, opened: OpenedSubmission, vault: EncryptedVaultSummary, vaultKey: SecretKeyHandle,
    discoveryKey: SecretKeyHandle, assertEpoch: () => void, operation: WorkspaceOperation,
  ): Promise<{ vaultId: string; entryId: string }> {
    const entryId = opened.target.entryId!;
    const detail = await this.withAuth(operation, token => this.deps.client.getEntry(token, vault.id, entryId, operation.signal));
    // The signed target and the authenticated Vault are the authority for the Entry response.
    if (detail.organizationId !== vault.organizationId || detail.vaultId !== vault.id || detail.id !== entryId)
      throw new WorkspaceError('invalid');
    // The backend rejects a moved target too; failing here avoids sealing for a stale revision.
    if (detail.currentRevision !== opened.target.expectedEntryRevision) throw new WorkspaceError('stale-target');
    const current = await openCurrentMemberSecret(detail.entryKey, detail.memberSecret, vaultKey,
      { organizationId: vault.organizationId, vaultId: vault.id, entryId, revision: detail.currentRevision });
    const next = mergeSubmissionUpdate(current, opened.payload, opened.payload.label);
    const material = await this.deps.writer.prepareEntryUpdate(vault, detail, current, next, vaultKey, discoveryKey, assertEpoch);
    const nextRevision = (BigInt(detail.currentRevision) + 1n).toString();
    const grant = await this.defaultGrant(opened.agentId, next,
      { vault, entryId, entryRevision: nextRevision, existingEntry: true }, operation);
    await operation.request(`/api/submissions/${submissionId}/approve-update`, 'POST', {
      submissionId,
      entry: material,
      ...(grant ? { grant } : {}),
    }, assertEpoch);
    return { vaultId: vault.id, entryId };
  }

  /** Grants the submitting Agent Inject on the approved Entry unless an active grant already covers it. */
  private async defaultGrant(
    agentId: string, secret: MemberSecretV1,
    scope: { vault: EncryptedVaultSummary; entryId: string; entryRevision: string; existingEntry?: boolean },
    operation: WorkspaceOperation,
  ): Promise<object | undefined> {
    if (await this.covered(agentId, scope.vault.id, scope.existingEntry ? scope.entryId : undefined, operation)) return undefined;
    const agent = await operation.request(`/api/agents/${agentId}`, 'GET') as AgentRecipient;
    if (agent.agentId !== agentId) throw new WorkspaceError('invalid');
    if (agent.status !== 'active' || !agent.publicKey || !agent.keySuiteId) return undefined;
    const approvedFieldIds = listGrantableFields(secret).map(field => field.id);
    if (approvedFieldIds.length === 0) return undefined;
    const grantId = this.deps.randomUUID();
    const grantEntry = await buildCanonicalGrantEnvelopeV3({
      secret, agentPublicKey: agent.publicKey, agentKeySuiteId: agent.keySuiteId,
      organizationId: scope.vault.organizationId, vaultId: scope.vault.id, grantId, agentId,
      entryId: scope.entryId, entryRevision: scope.entryRevision, grantEnvelopeRevision: '1', grantKeyVersion: 1,
      memberKeyGeneration: scope.vault.memberKeyGeneration, recipientKeyVersion: agent.recipientKeyVersion,
      approvedMethods: GRANT_METHOD_INJECT, approvedFieldIds,
    });
    return { grantId, vaultId: scope.vault.id, entryId: scope.entryId, agentId, grantEntry, fieldSelectionMode: 'all', methods: 'Inject' };
  }

  private async covered(agentId: string, vaultId: string, entryId: string | undefined, operation: WorkspaceOperation): Promise<boolean> {
    const visited = new Set<string>();
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ agentId, vaultId, status: 'active', pageSize: '100' });
      if (cursor) query.set('cursor', cursor);
      const page = await operation.request(`/api/grants?${query}`, 'GET') as Page<OrgGrant>;
      if (page.items.some(grant => grant.agentId === agentId && grant.vaultId === vaultId && (grant.type === 'full'
        || (entryId !== undefined && grant.type === 'granular'
          && (grant.entryId === entryId || grant.entryScopes.some(item => item.entryId === entryId)))))) return true;
      cursor = page.nextCursor ?? null;
      if (cursor !== null && visited.has(cursor)) throw new WorkspaceError('response');
      if (cursor !== null) visited.add(cursor);
    } while (cursor !== null);
    return false;
  }

  private async authority(operation: WorkspaceOperation): Promise<{ memberKey: MemberKey; userId: string; organizationId: string }> {
    const memberKey = this.deps.session.getMemberKey();
    const [userId, token] = await Promise.all([this.deps.session.getUserId(), this.deps.session.getAccessToken()]);
    operation.assertCurrent();
    const organizationId = token ? organizationIdFromAccessToken(token) : null;
    if (!memberKey || !userId || !organizationId || this.deps.session.getMemberKey() !== memberKey) throw new WorkspaceError('locked');
    return { memberKey, userId, organizationId };
  }

  private async withAuth<T>(operation: WorkspaceOperation, read: (token: string) => Promise<T>): Promise<T> {
    let token = await this.deps.session.getAccessToken();
    operation.assertCurrent();
    if (!token) throw new WorkspaceError('locked');
    try {
      const result = await read(token);
      operation.assertCurrent();
      return result;
    } catch (error) {
      operation.assertCurrent();
      if (!(error instanceof VaultClientError) || error.code !== 'unauthorized') throw error;
      token = await this.deps.session.refreshAccessToken();
      operation.assertCurrent();
      if (!token) throw new WorkspaceError('session');
      const result = await read(token);
      operation.assertCurrent();
      return result;
    }
  }
}

function isSubmissionCommand(command: WorkspaceCommand): command is SubmissionCommand {
  return command.type === 'workspace/review-submission' || command.type === 'workspace/submission-field'
    || command.type === 'workspace/approve-submission' || command.type === 'workspace/deny-submission'
    || command.type === 'workspace/restore-submission';
}

function urlHost(url: string | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' || protocol === 'http:' ? hostname.toLowerCase() : null;
}

/** Organization claim of the session's own access token; never accepted from a response being validated. */
export function organizationIdFromAccessToken(token: string): string | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const json: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '=')));
    const value = typeof json === 'object' && json !== null ? (json as Record<string, unknown>)['org_id'] : undefined;
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}
