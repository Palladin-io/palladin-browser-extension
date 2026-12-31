import type { SecretKeyHandle } from '@palladin/crypto'
import { passkeyCxfJson } from './passkey-cxf';
import { z } from 'zod';
import { encryptedReasonEnvelopeSchema } from '../vault/protocol2/entry-envelope-schema';
import { buildVaultScriptPackage } from '../vault/protocol2/script-package';
import {
  openEncryptedReason,
  generateTotp,
  parseOtpauthUri,
  buildCanonicalGrantEnvelope,
  buildCanonicalGrantEnvelopeV5,
  projectCanonicalGrantPayloadV5,
  listCanonicalGrantableFieldIds,
  GRANT_DELIVERY_POLICY,
  type currentVaultPlaintext,
  type EntryShareField,
  createEntryShareSnapshot,
  entryShareFields,
  entryShareFragment,
  entrySharePath,
  prepareEntryShare,
  toBase64Url,
  wipe,
  openCurrentMemberSecret,
} from '@palladin/crypto';
import type {
  WorkspaceCommand,
  WorkspaceReply,
} from '../../shared/workspace/commands';
import type {
  AuditLogItem,
  OrgGrant,
  Page,
  CreateEntryShareInput,
  ShareCreationChallenge,
} from '../../shared/workspace/contracts';
import type { Protocol2VaultClient } from '../vault/protocol2/client';
import type { VaultKeyEpochFloor } from '../vault/protocol2/key-epoch-floor';
import type { Protocol2VaultDataService, Protocol2SessionAccessor } from '../vault/protocol2/service';
import { authenticated } from './authenticated';
import { BROWSER_CHANNELS, formatGrantMethods, isCredentialDeliveryMask, parseGrantMethods } from '../../shared/workspace/grant-methods';
import { WorkspaceError, type WorkspaceOperation } from './service';
import { normalizeSignInAccount, readSignInMethods, type SignInBinding } from '../../shared/signin/binding';
import { SIGN_IN_FIELD_LABELS } from '../signin/coordinator';
import { openMemberVaultProjection } from '../../shared/crypto/member-key';
import type { EntrySignInView } from '../../shared/workspace/commands';

function signInView(secret: currentVaultPlaintext.MemberSecretV1): EntrySignInView {
  if (secret.entryType !== 'credential') return { status: 'unsupported' };
  return { status: 'methods', methods: readSignInMethods(secret).map(method => ({ id: method.id, provider: method.binding.provider, account: method.binding.account, agentVisible: method.agentVisible })) };
}

type PasskeySecret = Extract<currentVaultPlaintext.MemberSecretV1, { entryType: 'passkey' }>;

/** The core's field list is a share projection and carries no passkey, so its own fields are listed here. */
function passkeyFields(secret: PasskeySecret): EntryShareField[] {
  const { rpId, username, algorithm, createdAt, privateKey, notes, customFields } = secret.content;
  const common = entryShareFields({ ...secret, entryType: 'key', content: { value: '', notes, customFields } }).fields;
  return [
    { id: 'passkey.rpId', label: '', type: 'text', value: rpId },
    ...(username ? [{ id: 'passkey.username', label: '', type: 'text', value: username } as const] : []),
    { id: 'passkey.algorithm', label: '', type: 'text', value: algorithm === -49 ? 'ML-DSA-65' : 'ES256' },
    ...(createdAt ? [{ id: 'passkey.createdAt', label: '', type: 'text', value: createdAt } as const] : []),
    { id: 'passkey.privateKey', label: '', type: 'concealed', value: privateKey },
    ...common.filter(field => field.id !== 'key.value'),
  ];
}

interface OpenedGrantReason {
  grant: OrgGrant;
  reason: string | null;
}

const AUDIT_REASON_EVENTS = new Set(['credential.accessed', 'grant.requested', 'grant.approved', 'grant.denied']);
const uuid = z.string().uuid();

function auditReasonKey(item: AuditLogItem): string | null {
  const grantId = item.metadata.grantId;
  if (!AUDIT_REASON_EVENTS.has(item.eventType) || !uuid.safeParse(grantId).success || !uuid.safeParse(item.vaultId).success)
    return null;
  return `${item.vaultId}/${grantId}`;
}

// The audit row and the grant record are independent server records; a reason is shown only on rows naming the same agent and scope.
function auditRowMatchesGrant(item: AuditLogItem, grant: OrgGrant): boolean {
  if (!item.agentId || item.agentId !== grant.agentId) return false;
  if (grant.type === 'full') return true;
  return Boolean(item.entryId) && item.entryId === (grant.entryId ?? grant.scriptEntryId);
}

interface PendingShare {
  scope: string;
  input: CreateEntryShareInput;
  url: string;
  createdAt: number;
}
export class EntryActions {
  private readonly pendingShares = new Map<string, PendingShare>();
  private readonly inFlight = new Map<string, Promise<WorkspaceReply | null>>();
  private readonly cancelled = new Set<string>();
  constructor(
    private readonly deps: {
      client: Pick<Protocol2VaultClient, 'getVault' | 'getEntry'>;
      session: Protocol2SessionAccessor;
      data: Pick<Protocol2VaultDataService, 'revealCurrentEntry'>;
      keyEpochFloor: VaultKeyEpochFloor;
      webUrl(): string;
      setSignIn?(vaultId: string, entryId: string, binding: Omit<SignInBinding, 'entry'> | null, label: string,
        stillAuthorized: () => Promise<boolean>, fieldId: string | null, agentVisible: boolean): Promise<unknown>;
    },
  ) {}
  clear(): void {
    this.pendingShares.clear();
    this.inFlight.clear();
    this.cancelled.clear();
  }

  async handle(
    command: WorkspaceCommand,
    operation: WorkspaceOperation,
  ): Promise<WorkspaceReply | null> {
    if (command.type === 'workspace/discard-share') {
      if (this.inFlight.has(command.operationId))
        this.cancelled.add(command.operationId);
      this.pendingShares.delete(command.operationId);
      return { ok: true, data: null };
    }
    if (command.type !== 'workspace/create-share')
      return this.execute(command, operation);
    const existing = this.inFlight.get(command.operationId);
    if (existing) throw new WorkspaceError('conflict');
    const webUrl = this.deps.webUrl();
    const assertCurrent = () => {
      operation.assertCurrent();
      if (this.deps.webUrl() !== webUrl || this.cancelled.has(command.operationId))
        throw new WorkspaceError('locked');
    };
    const pending = this.execute(command, {
      ...operation,
      assertCurrent,
      request: async (path, method, body) => {
        assertCurrent();
        const response = await operation.request(path, method, body);
        assertCurrent();
        return response;
      },
    });
    this.inFlight.set(command.operationId, pending);
    try {
      return await pending;
    } finally {
      this.inFlight.delete(command.operationId);
      this.cancelled.delete(command.operationId);
    }
  }

  private async execute(
    command: WorkspaceCommand,
    operation: WorkspaceOperation,
  ): Promise<WorkspaceReply | null> {
    if (command.type === 'workspace/grant-reason') return this.grantReason(command, operation);
    if (
      command.type === 'workspace/review-grant' ||
      command.type === 'workspace/approve-grant'
    )
      return this.grant(command, operation);
    if (command.type === 'workspace/discard-share') {
      this.pendingShares.delete(command.operationId);
      return { ok: true, data: null };
    }
    if (command.type === 'workspace/sign-in') {
      if (!this.deps.setSignIn) throw new WorkspaceError('invalid');
      operation.assertCurrent();
      const binding = command.binding === null ? null
        : { provider: command.binding.provider, account: normalizeSignInAccount(command.binding.account) };
      await this.deps.setSignIn(command.vaultId, command.entryId, binding, SIGN_IN_FIELD_LABELS[command.locale],
        async () => { operation.assertCurrent(); return true; }, command.fieldId, command.agentVisible);
      operation.assertCurrent();
      return { ok: true, data: null };
    }
    if (
      command.type !== 'workspace/detail' &&
      command.type !== 'workspace/field' &&
      command.type !== 'workspace/passkey-cxf' &&
      command.type !== 'workspace/create-share'
    )
      return null;
    if (command.type === 'workspace/passkey-cxf') {
      operation.assertCurrent();
      const secret = await this.deps.data.revealCurrentEntry(command.vaultId, command.entryId);
      operation.assertCurrent();
      if (secret.entryType !== 'passkey') throw new WorkspaceError('invalid');
      return { ok: true, data: { value: passkeyCxfJson(secret) } };
    }
    if (command.type === 'workspace/create-share') {
      for (const [id, share] of this.pendingShares)
        if (Date.now() - share.createdAt > 15 * 60_000)
          this.pendingShares.delete(id);
      const pending = this.pendingShares.get(command.operationId);
      if (pending) {
        if (pending.scope !== JSON.stringify(command))
          throw new WorkspaceError('invalid');
        return this.submitShare(command, pending, operation);
      }
      if (this.pendingShares.size >= 20) throw new WorkspaceError('invalid');
    }
    if (command.type === 'workspace/detail' || command.type === 'workspace/field') {
      operation.assertCurrent();
      const secret = await this.deps.data.revealCurrentEntry(command.vaultId, command.entryId);
      operation.assertCurrent();
      const fields = secret.entryType === 'passkey' ? passkeyFields(secret) : entryShareFields(secret).fields;
      if (command.type === 'workspace/detail') return {
        ok: true,
        data: {
          fields: fields.map(field => ({ ...field, value: field.type === 'concealed' || field.type === 'totp' ? null : field.value })),
          signIn: signInView(secret),
        },
      };
      const field = fields.find(field => field.id === command.fieldId);
      if (!field) throw new WorkspaceError('invalid');
      const params = field.type === 'totp' ? parseOtpauthUri(field.value) : null;
      if (field.type === 'totp' && !params) throw new WorkspaceError('invalid');
      const code = params ? await generateTotp(params) : null;
      operation.assertCurrent();
      return { ok: true, data: { value: code?.code ?? field.value, ...(code ? { expiresIn: code.expiresIn } : {}) } };
    }
    const webUrl = this.deps.webUrl();
    return this.withEntry(
      command,
      operation,
      'read',
      async ({ vault, detail, secret }) => {
        if (secret.entryType === 'passkey') throw new WorkspaceError('invalid');
        const challenge = (await operation.request(
          `${this.path(command)}/creation-challenge`,
          'POST',
          {},
        )) as ShareCreationChallenge;
        if (challenge.sourceRevision !== detail.currentRevision)
          throw new WorkspaceError('conflict');
        const expiresAt = new Date(
          Date.now() + command.hours * 3_600_000,
        ).toISOString();
        const material = await prepareEntryShare(
          {
            organizationId: vault.organizationId,
            vaultId: command.vaultId,
            entryId: command.entryId,
            shareId: challenge.shareId,
            sourceRevision: challenge.sourceRevision,
            expiresAt,
          },
          createEntryShareSnapshot(secret),
        );
        try {
          operation.assertCurrent();
          const pending: PendingShare = {
            scope: JSON.stringify(command),
            createdAt: Date.now(),
            input: {
              shareId: challenge.shareId,
              sourceRevision: challenge.sourceRevision,
              expiresAt,
              maximumReceipts: command.maximumReceipts,
              recipientMode: command.recipientEmail
                ? 'namedRecipient'
                : 'anyoneWithLink',
              recipientEmail: command.recipientEmail,
              protection: command.protection,
              protectionSecret:
                command.protection === 'none' ? null : command.protectionSecret,
              notifyOnFirstReceipt: command.notifyOnFirstReceipt,
              nonce: material.nonce,
              ciphertext: material.ciphertext,
              accessToken: toBase64Url(material.accessToken),
            },
            url: `${webUrl}${entrySharePath(challenge.shareId)}${entryShareFragment(material)}`,
          };
          this.pendingShares.set(command.operationId, pending);
          return await this.submitShare(command, pending, operation);
        } finally {
          wipe(material.key);
          wipe(material.accessToken);
        }
      },
    );
  }

  private async grantReason(
    command: Extract<WorkspaceCommand, { type: 'workspace/grant-reason' }>,
    operation: WorkspaceOperation,
  ): Promise<WorkspaceReply> {
    const { reason } = await this.openGrantReason(command.vaultId, command.grantId, operation);
    return { ok: true, data: { reason } };
  }

  /** Adds decrypted request reasons to an audit page; a row whose grant cannot be opened or matched gets none. */
  async attachAuditReasons(page: Page<AuditLogItem>, operation: WorkspaceOperation): Promise<Page<AuditLogItem>> {
    const grants = new Map<string, Promise<OpenedGrantReason | null>>();
    const vaults = new Map<string, ReturnType<Protocol2VaultClient['getVault']>>();
    for (const item of page.items) {
      const key = auditReasonKey(item);
      if (key && !grants.has(key))
        grants.set(key, this.openGrantReason(item.vaultId!, item.metadata.grantId!, operation, vaults).catch(() => null));
    }
    // Only a reason verified here reaches the popup; a server-supplied `reason` field is never shown.
    const items = await Promise.all(page.items.map(async item => {
      const key = auditReasonKey(item);
      const opened = key ? await grants.get(key) : null;
      return { ...item, reason: opened?.reason && auditRowMatchesGrant(item, opened.grant) ? opened.reason : null };
    }));
    operation.assertCurrent();
    return { ...page, items };
  }

  private async openGrantReason(
    vaultId: string,
    grantId: string,
    operation: WorkspaceOperation,
    vaults = new Map<string, ReturnType<Protocol2VaultClient['getVault']>>(),
  ): Promise<OpenedGrantReason> {
    const grant = await operation.request(`/api/vaults/${vaultId}/grants/${grantId}`, 'GET') as OrgGrant;
    if (grant.id !== grantId || grant.vaultId !== vaultId) throw new WorkspaceError('invalid');
    if (!grant.encryptedReason) return { grant, reason: null };
    const envelope = encryptedReasonEnvelopeSchema.safeParse(grant.encryptedReason);
    if (!envelope.success || !grant.agentId || !grant.agentSigningPublicKey || !grant.agentSigningKeyVersion || !grant.agentSigningKeyFingerprint || !grant.agentSigningKey) throw new WorkspaceError('reason-contract');
    const memberKey = this.deps.session.getMemberKey();
    const userId = await this.deps.session.getUserId();
    operation.assertCurrent();
    if (!memberKey || !userId) throw new WorkspaceError('locked');
    let pendingVault = vaults.get(vaultId);
    if (!pendingVault) {
      pendingVault = this.withAuth(operation, token => this.deps.client.getVault(token, vaultId, operation.signal));
      vaults.set(vaultId, pendingVault);
    }
    const vault = await pendingVault;
    operation.assertCurrent();
    if (vault.id !== vaultId) throw new WorkspaceError('invalid');
    const opened = await this.deps.keyEpochFloor.observe(userId, vault, () => openMemberVaultProjection(vault, memberKey, userId))
      .catch(() => { throw new WorkspaceError('reason-key'); });
    try {
      operation.assertCurrent();
      // Historical reasons use their signed key version; authenticated grant/Vault state supplies scope authority.
      const reason = await openEncryptedReason(envelope.data, vault.vaultPrivateKeys, opened.vaultKey, {
        publicKey: grant.agentSigningPublicKey,
        keyVersion: grant.agentSigningKeyVersion,
        keyFingerprint: grant.agentSigningKeyFingerprint,
        current: grant.agentSigningKey,
        // Display only: a reason accepted before the Agent's key rotation stays readable. Approval never sets this.
        acceptFrozenAfterRotation: true,
      }, {
        organizationId: vault.organizationId,
        vaultId,
        grantId,
        agentId: grant.agentId,
        vaultAgentMessageKeySuiteId: vault.vaultAgentMessageKeySuiteId,
        ...(grant.entryId ?? grant.scriptEntryId ? { entryId: (grant.entryId ?? grant.scriptEntryId)! } : {}),
      }).catch(() => { throw new WorkspaceError('reason-proof'); });
      operation.assertCurrent();
      return { grant, reason };
    } finally { opened.vaultKey.free(); }
  }

  private async grant(
    command: Extract<
      WorkspaceCommand,
      { type: 'workspace/review-grant' | 'workspace/approve-grant' }
    >,
    operation: WorkspaceOperation,
  ): Promise<WorkspaceReply> {
    const grant = (await operation.request(
      `/api/vaults/${command.vaultId}/grants/${command.grantId}`,
      'GET',
    )) as OrgGrant;
    if (
      grant.id !== command.grantId ||
      grant.vaultId !== command.vaultId ||
      !grant.agentId
    )
      throw new WorkspaceError('invalid');
    const entryId =
      grant.type === 'scriptExecution'
        ? (grant.scriptEntryId ?? grant.entryId)
        : grant.entryId;
    if (
      !entryId ||
      (grant.type !== 'granular' && grant.type !== 'scriptExecution')
    )
      throw new WorkspaceError('invalid');
    return this.withEntry(
      { vaultId: command.vaultId, entryId },
      operation,
      command.type === 'workspace/approve-grant' ? 'write' : 'read',
      async ({ vault, detail, secret, vaultKey, assertEpoch }) => {
        if (secret.entryType === 'passkey' || secret.entryType === 'bankAccount') throw new WorkspaceError('invalid');
        const requestedMethods = requestedGrantMethods(grant.methods);
        const fieldIds = listCanonicalGrantableFieldIds(secret);
        if (
          command.type === 'workspace/approve-grant' &&
          (command.entryId !== entryId ||
            command.revision !== detail.currentRevision)
        )
          throw new WorkspaceError('conflict');
        if (
          command.type === 'workspace/approve-grant' &&
          // The approver may add channels the Agent did not request (owner decision 2026-12-19).
          (!isCredentialDeliveryMask(command.methods) ||
            secret.entryType === 'creditCard')
        )
          throw new WorkspaceError('invalid');
        const reasonEnvelope = encryptedReasonEnvelopeSchema.safeParse(
          grant.encryptedReason,
        );
        if (
          !reasonEnvelope.success ||
          !grant.agentSigningPublicKey ||
          !grant.agentSigningKeyVersion ||
          !grant.agentSigningKeyFingerprint ||
          !grant.agentSigningKey ||
          reasonEnvelope.data.descriptor.binding.requestedMethods !==
            requestedMethods ||
          reasonEnvelope.data.descriptor.binding.recipientKeyVersion !==
            vault.currentKeyEpoch.agentMessageKeyVersion
        )
          throw new WorkspaceError('invalid');
        const reason = await openEncryptedReason(
          reasonEnvelope.data,
          vault.vaultPrivateKeys,
          vaultKey,
          {
            publicKey: grant.agentSigningPublicKey,
            keyVersion: grant.agentSigningKeyVersion,
            keyFingerprint: grant.agentSigningKeyFingerprint,
            current: grant.agentSigningKey,
          },
          {
            organizationId: vault.organizationId,
            vaultId: command.vaultId,
            entryId,
            grantId: command.grantId,
            agentId: grant.agentId!,
            vaultAgentMessageKeySuiteId: vault.vaultAgentMessageKeySuiteId,
          },
        );
        operation.assertCurrent();
        if (command.type === 'workspace/review-grant')
          return {
            ok: true,
            data: {
              grant,
              reason,
              entryId,
              revision: detail.currentRevision,
              methods: requestedMethods,
              browserChannels: await deliversBrowserChannels(secret, fieldIds),
              fields: fieldIds.map((id) => ({
                id,
                label:
                  secret.content.customFields.find((field) => field.id === id)
                    ?.label ?? id,
              })),
            },
          };
        const policy =
          command.policy.kind === 'time'
            ? { expiresAt: command.policy.expiresAt }
            : command.policy.kind === 'uses'
              ? { queryLimit: command.policy.queryLimit }
              : {};
        if (
          command.policy.kind === 'time' &&
          Date.parse(command.policy.expiresAt) <= Date.now()
        )
          throw new WorkspaceError('invalid');
        const agent = (await operation.request(
          `/api/agents/${grant.agentId}`,
          'GET',
        )) as {
          agentId: string;
          publicKey: string | null;
          keySuiteId: string | null;
          recipientKeyVersion: number;
          accessEpoch: number;
        };
        if (agent.agentId !== grant.agentId || !agent.publicKey || !agent.keySuiteId)
          throw new WorkspaceError('invalid');
        assertEpoch();
        let material: object;
        if (grant.type === 'scriptExecution') {
          if (command.methods !== 2) throw new WorkspaceError('invalid');
          material = {
            scriptPackage: await buildVaultScriptPackage({
              vault,
              vaultKey,
              scriptEntryId: entryId,
              scriptRevision: detail.currentRevision,
              secret,
              agentId: grant.agentId!,
              agentPublicKey: agent.publicKey,
              agentKeySuiteId: agent.keySuiteId,
              recipientKeyVersion: agent.recipientKeyVersion,
              agentAccessEpoch: agent.accessEpoch,
              grantId: grant.id,
              packageRevision: '1',
              open: async (id) =>
                this.withEntry(
                  { vaultId: vault.id, entryId: id },
                  operation,
                  'read',
                  async ({ secret, detail }) => ({
                    secret,
                    revision: detail.currentRevision,
                  }),
                ),
            }),
          };
        } else {
          const selected = new Set(command.fields);
          if (
            detail.deliveryPolicy === 'callOnly' ||
            !selected.size ||
            selected.size !== command.fields.length ||
            command.fields.some((id) => !fieldIds.includes(id)) ||
            (command.selection === 'all' && selected.size !== fieldIds.length)
          )
            throw new WorkspaceError('invalid');
          material = {
            // Only GrantPayload v5 may carry Hermes or Playwright.
            grantEntry: await (command.methods & BROWSER_CHANNELS
              ? buildCanonicalGrantEnvelopeV5
              : buildCanonicalGrantEnvelope)({
              secret,
              organizationId: vault.organizationId,
              vaultId: command.vaultId,
              entryId,
              grantId: grant.id,
              agentId: grant.agentId!,
              agentPublicKey: agent.publicKey,
              agentKeySuiteId: agent.keySuiteId,
              entryRevision: detail.currentRevision,
              grantEnvelopeRevision: '1',
              grantKeyVersion: 1,
              recipientKeyVersion: agent.recipientKeyVersion,
              memberKeyGeneration: vault.memberKeyGeneration,
              approvedFieldIds: command.fields,
              approvedMethods: command.methods,
              deliveryPolicy: GRANT_DELIVERY_POLICY[detail.deliveryPolicy],
              ...policy,
              ...(command.policy.kind === 'uses'
                ? { remainingUses: command.policy.queryLimit }
                : {}),
            }),
            fieldSelectionMode: command.selection,
          };
        }
        operation.assertCurrent();
        const latest = (await operation.request(
          `/api/vaults/${command.vaultId}/entries/${entryId}`,
          'GET',
        )) as { currentRevision: string };
        if (latest.currentRevision !== command.revision)
          throw new WorkspaceError('conflict');
        await operation.request(
          `/api/vaults/${command.vaultId}/grants/${command.grantId}/approve`,
          'PUT',
          {
            ...material,
            ...policy,
            methods: formatGrantMethods(command.methods),
          },
          assertEpoch,
        );
        return { ok: true, data: null };
      },
    );
  }

  private async submitShare(
    command: { vaultId: string; entryId: string },
    pending: PendingShare,
    operation: WorkspaceOperation,
  ): Promise<WorkspaceReply> {
    await operation.request(this.path(command), 'POST', pending.input);
    return {
      ok: true,
      data: { url: pending.url, shareId: pending.input.shareId },
    };
  }

  private path(scope: { vaultId: string; entryId: string }): string {
    return `/api/vaults/${scope.vaultId}/entries/${scope.entryId}/sharing`;
  }

  private withAuth<T>(operation: WorkspaceOperation, read: (token: string) => Promise<T>): Promise<T> {
    return authenticated(this.deps.session, operation, read);
  }

  private async withEntry<T>(
    scope: { vaultId: string; entryId: string },
    operation: WorkspaceOperation,
    access: 'read' | 'write',
    use: (entry: {
      vault: Awaited<ReturnType<Protocol2VaultClient['getVault']>>;
      detail: Awaited<ReturnType<Protocol2VaultClient['getEntry']>>;
      secret: currentVaultPlaintext.MemberSecretV1;
      vaultKey: SecretKeyHandle;
      assertEpoch: () => void;
    }) => Promise<T>,
  ) {
    const memberKey = this.deps.session.getMemberKey();
    const userId = await this.deps.session.getUserId();
    operation.assertCurrent();
    if (!memberKey || !userId) throw new WorkspaceError('locked');
    const [vault, detail] = await this.withAuth(operation, token => Promise.all([
      this.deps.client.getVault(token, scope.vaultId, operation.signal),
      this.deps.client.getEntry(
        token,
        scope.vaultId,
        scope.entryId,
        operation.signal,
      ),
    ]));
    operation.assertCurrent();
    // The authenticated Vault projection supplies organization authority; request IDs supply Vault/Entry authority.
    if (
      vault.id !== scope.vaultId ||
      detail.vaultId !== scope.vaultId ||
      detail.id !== scope.entryId ||
      detail.organizationId !== vault.organizationId
    )
      throw new WorkspaceError('invalid');
    const open = () => openMemberVaultProjection(vault, memberKey, userId);
    // Grant material is sealed under this key, so a write must not accept a rolled-back epoch.
    const opened = access === 'write'
      ? await this.deps.keyEpochFloor.openForWrite(userId, vault, open)
      : await this.deps.keyEpochFloor.observe(userId, vault, open);
    try {
      operation.assertCurrent();
      const secret = await openCurrentMemberSecret(
        detail.entryKey,
        detail.memberSecret,
        opened.vaultKey,
        {
          organizationId: vault.organizationId,
          vaultId: scope.vaultId,
          entryId: scope.entryId,
          revision: detail.currentRevision,
        },
      );
      operation.assertCurrent();
      // An MCP server holds its own keys and is never shared, granted per field or referenced by a Script.
      if (secret.entryType === 'mcp') throw new WorkspaceError('invalid');
      return await use({ vault, detail, secret, vaultKey: opened.vaultKey,
        assertEpoch: () => this.deps.keyEpochFloor.assertCurrent(userId, vault) });
    } finally {
      opened.vaultKey.free();
    }
  }
}

// An unknown name fails closed instead of silently narrowing the request bound into the reason.
function requestedGrantMethods(value: string | null | undefined): number {
  let mask: number;
  try { mask = parseGrantMethods(value); } catch { throw new WorkspaceError('invalid'); }
  if (!isCredentialDeliveryMask(mask)) throw new WorkspaceError('invalid');
  return mask;
}

// Mirrors the crypto producer's GrantPayload v5 rule so the approver is not offered a channel the
// envelope build would refuse; the producer remains the authority.
async function deliversBrowserChannels(secret: currentVaultPlaintext.MemberSecretV1, fieldIds: readonly string[]): Promise<boolean> {
  if (secret.entryType !== 'key' && secret.entryType !== 'credential') return false;
  const payload = await projectCanonicalGrantPayloadV5(secret, fieldIds);
  return 'fields' in payload && payload.fields.some((field) => field.id === `${secret.entryType}.url` && typeof field.value === 'string' && field.value !== '');
}
