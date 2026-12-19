import { memberKeyHandle } from '../../test/key-handles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createCapturedCredentialSecret,
  KEY_WRAPPER_SUITE,
  openEntryShare,
  parseEntryShareFragment,
} from '@palladin/crypto';
import { EntryActions } from './entry-actions';
import { VaultClientError } from '../vault/transport';
import { VaultKeyEpochFloor } from '../vault/protocol2/key-epoch-floor';
import type { Protocol2VaultClient } from '../vault/protocol2/client';
import { WorkspaceError, type WorkspaceOperation } from './service';
import type { AuditLogItem, CreateEntryShareInput } from '../../shared/workspace/contracts';

const cryptoMocks = vi.hoisted(() => ({
  openMemberVaultProjection: vi.fn(),
  openCurrentMemberSecret: vi.fn(),
  buildCanonicalGrantEnvelope: vi.fn(),
  buildCanonicalGrantEnvelopeV4: vi.fn(),
  openEncryptedReason: vi.fn(),
}));
import { createPasskey } from '@palladin/crypto';
vi.mock('@palladin/crypto', async (original) => ({
  ...(await original<typeof import('@palladin/crypto')>()),
  ...cryptoMocks,
}));
vi.mock('@shared/crypto/member-key', () => ({
  openMemberVaultProjection: (...args: unknown[]) => (cryptoMocks.openMemberVaultProjection as (...a: unknown[]) => unknown)(...args),
}));
const vaultId = '11111111-1111-4111-8111-111111111111';
const entryId = '22222222-2222-4222-8222-222222222222';
const organizationId = '33333333-3333-4333-8333-333333333333';
const shareId = '44444444-4444-4444-8444-444444444444';
const userId = '55555555-5555-4555-8555-555555555555';
const agentId = '66666666-6666-4666-8666-666666666666';
const grantId = '77777777-7777-4777-8777-777777777777';
const command = {
  type: 'workspace/create-share' as const,
  vaultId,
  entryId,
  operationId: shareId,
  hours: 24 as const,
  maximumReceipts: null,
  recipientEmail: null,
  protection: 'none' as const,
  protectionSecret: null,
  notifyOnFirstReceipt: false,
};
const source = createCapturedCredentialSecret({
  label: 'Synthetic entry',
  username: 'synthetic',
  password: 'synthetic-password',
  url: 'https://example.test',
  urlDomain: 'example.test',
});

function setup() {
  const vault = {
    id: vaultId,
    organizationId,
    memberKeyGeneration: 1,
    currentKeyEpoch: { vaultKeyVersion: 1, agentMessageKeyVersion: 1 },
    vaultPrivateKeys: [],
    vaultAgentMessageKeySuiteId: KEY_WRAPPER_SUITE.active,
  };
  const detail = {
    id: entryId,
    vaultId,
    organizationId,
    currentRevision: '4',
    entryKey: {},
    memberSecret: {},
    deliveryPolicy: 'standard',
  };
  const client = {
    getVault: vi.fn(async () => vault),
    getEntry: vi.fn(async () => detail),
  };
  const memberKey = { memberKeyVersion: 1, privateKey: memberKeyHandle() };
  cryptoMocks.openMemberVaultProjection.mockImplementation(async () => ({
    vaultKey: { free: vi.fn() },
  }));
  cryptoMocks.openCurrentMemberSecret.mockResolvedValue(source);
  cryptoMocks.openEncryptedReason.mockResolvedValue(
    'Synthetic approved purpose',
  );
  cryptoMocks.buildCanonicalGrantEnvelope.mockResolvedValue({
    ciphertext: 'synthetic-ciphertext',
  });
  const webUrl = vi.fn(() => 'https://web.example.test');
  const session = {
    getUserId: async () => userId,
    getMemberKey: () => memberKey,
    getAccessToken: vi.fn(async () => 'test-token'),
    refreshAccessToken: vi.fn<() => Promise<string | null>>(async () => null),
  };
  const keyEpochFloor = new VaultKeyEpochFloor();
  const actions = new EntryActions({
    keyEpochFloor,
    data: { revealCurrentEntry: vi.fn(async () => source) },
    client: client as unknown as Pick<
      Protocol2VaultClient,
      'getVault' | 'getEntry'
    >,
    webUrl, session,
  });
  const request = vi.fn<WorkspaceOperation['request']>(async (path) =>
    path.endsWith('/creation-challenge')
      ? { shareId, sourceRevision: '4', expiresAt: '2030-01-01T00:00:00Z' }
      : null,
  );
  const operation: WorkspaceOperation = {
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
    request,
  };
  return { actions, operation, request, client, detail, webUrl, session, keyEpochFloor };
}

const agentSigningKey = { signatureSuiteId: 'palladin-ed25519-mldsa65-v1', keyKind: 2, keyVersion: 2, publicKey: 'synthetic-hybrid-key' };

function mockGrantRequests(request: ReturnType<typeof setup>['request']) {
  const scope = {
    organizationId,
    vaultId,
    entryId,
    grantOrRequestId: grantId,
    agentId,
    memberId: null,
  };
  const reason = {
    descriptor: {
      protocolVersion: 2,
      cryptoSuiteId: 'palladin-vault-xchacha-v1',
      purpose: 'encryptedReason',
      scope,
      resourceRevision: '1',
      keyVersion: 1,
      memberKeyGeneration: 1,
      binding: {
        wrapperSuiteId: 'palladin-x25519-sealed-box-v1',
        recipientKeyVersion: 1,
        recipientKeyFingerprint: 'AA',
        requestedMethods: 4,
      },
    },
    encodedSuitePayload: 'AA',
    agentSignature: 'AA',
    signatureSuiteId: agentSigningKey.signatureSuiteId,
    agentSigningKeyVersion: agentSigningKey.keyVersion,
    wrappedReasonDek: {
      descriptor: {
        protocolVersion: 2,
        wrapperSuiteId: 'palladin-x25519-sealed-box-v1',
        purpose: 'reasonDek',
        scope: { organizationId, vaultId, entryId, grantOrRequestId: grantId, agentId },
        resourceRevision: '1',
        wrappedKeyVersion: 1,
        memberKeyGeneration: 1,
        recipientKeyKind: 'vaultAgentMessage',
        recipientKeyVersion: 1,
        recipientFingerprint: 'AA',
        parentDescriptorHash: 'AA',
      },
      encodedSealedKeyPackage: 'AA',
    },
  };
  // Mirrors the request layer, which runs `beforeSend` immediately before each fetch.
  request.mockImplementation(async (path, _method, _body, beforeSend) => {
    beforeSend?.();
    return path.endsWith(`/grants/${grantId}`)
      ? {
          id: grantId,
          vaultId,
          entryId,
          agentId,
          type: 'granular',
          methods: 'Inject',
          encryptedReason: reason,
          agentSigningPublicKey: 'AA',
          agentSigningKeyVersion: 1,
          agentSigningKeyFingerprint: 'AA',
          agentSigningKey,
        }
      : path.endsWith(`/agents/${agentId}`)
        ? { agentId, publicKey: 'AA', keySuiteId: KEY_WRAPPER_SUITE.active, recipientKeyVersion: 3, accessEpoch: 2 }
        : path.endsWith(`/entries/${entryId}`)
          ? { currentRevision: '4' }
          : null;
  });
  return reason;
}

beforeEach(() => vi.resetAllMocks());
describe('encrypted workspace operations', () => {
  it('shares interoperable ciphertext and puts the decryption key only in the link fragment', async () => {
    const { actions, operation, request } = setup();
    const result = await actions.handle(command, operation);
    if (!result?.ok || !result.data || !('url' in result.data))
      throw new Error('Expected link');
    const posted = request.mock.calls.find((call) =>
      call[0].endsWith('/sharing'),
    )?.[2] as CreateEntryShareInput;
    expect(JSON.stringify(posted)).not.toContain(source.content.password);
    expect(JSON.stringify(posted)).not.toContain(source.memberLabel);
    const url = new URL(result.data.url);
    expect(url.search).toBe('');
    const secrets = parseEntryShareFragment(url.hash);
    expect(JSON.stringify(posted)).not.toContain(
      new URLSearchParams(url.hash.slice(1)).get('key'),
    );
    const snapshot = await openEntryShare(
      posted,
      {
        organizationId,
        vaultId,
        entryId,
        shareId,
        sourceRevision: '4',
        expiresAt: posted.expiresAt,
      },
      shareId,
      secrets.key,
    );
    expect(
      snapshot.fields.find((field) => field.id === 'credential.password')
        ?.value,
    ).toBe(source.content.password);
  });

  it('retries an uncertain create with the identical challenge and encrypted payload', async () => {
    const { actions, operation, request } = setup();
    let fail = true;
    request.mockImplementation(async (path) => {
      if (path.endsWith('/creation-challenge'))
        return { shareId, sourceRevision: '4' };
      if (fail) {
        fail = false;
        throw new Error('Lost response');
      }
      return null;
    });
    await expect(actions.handle(command, operation)).rejects.toThrow(
      'Lost response',
    );
    const first = request.mock.calls[1]?.[2];
    await actions.handle(command, operation);
    expect(
      request.mock.calls.filter((call) =>
        call[0].endsWith('/creation-challenge'),
      ),
    ).toHaveLength(1);
    expect(request.mock.calls[2]?.[2]).toEqual(first);
  });

  it('does not encrypt a substituted Entry or Vault coordinate', async () => {
    const { actions, operation, client, detail } = setup();
    client.getEntry.mockResolvedValue({ ...detail, vaultId: organizationId });
    await expect(actions.handle(command, operation)).rejects.toMatchObject({
      code: 'invalid',
    });
    expect(cryptoMocks.openCurrentMemberSecret).not.toHaveBeenCalled();
    expect(operation.request).not.toHaveBeenCalled();
  });

  it('does not post after the session changes during decryption', async () => {
    const { actions, operation, request } = setup();
    let locked = false;
    operation.assertCurrent = () => {
      if (locked) throw new WorkspaceError('locked');
    };
    cryptoMocks.openCurrentMemberSecret.mockImplementation(async () => {
      locked = true;
      return source;
    });
    await expect(actions.handle(command, operation)).rejects.toMatchObject({
      code: 'locked',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it('projects concealed values as masks until an explicit field request', async () => {
    const { actions, operation, client } = setup();
    const result = await actions.handle(
      { type: 'workspace/detail', vaultId, entryId },
      operation,
    );
    expect(JSON.stringify(result)).not.toContain(source.content.password);
    expect(client.getVault).not.toHaveBeenCalled();
    expect(client.getEntry).not.toHaveBeenCalled();
    expect(
      await actions.handle(
        {
          type: 'workspace/field',
          vaultId,
          entryId,
          fieldId: 'credential.password',
        },
        operation,
      ),
    ).toEqual({ ok: true, data: { value: source.content.password } });
  });

  it('rejects approval after the reviewed Entry changed and never builds an envelope', async () => {
    const { actions, operation, request } = setup();
    request.mockResolvedValue({
      id: grantId,
      vaultId,
      entryId,
      agentId,
      type: 'granular',
      methods: 'Inject',
    });
    await expect(
      actions.handle(
        {
          type: 'workspace/approve-grant',
          vaultId,
          grantId,
          entryId,
          revision: '3',
          methods: 4,
          fields: ['credential.password'],
          selection: 'selected',
          policy: { kind: 'uses', queryLimit: 1 },
        },
        operation,
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(cryptoMocks.buildCanonicalGrantEnvelope).not.toHaveBeenCalled();
    expect(request.mock.calls.some((call) => call[1] === 'PUT')).toBe(false);
  });

  describe('audit reasons', () => {
    const row = (overrides: Partial<AuditLogItem> = {}): AuditLogItem => ({
      id: 'audit-1',
      eventType: 'grant.requested',
      actorType: 'agent',
      createdAt: '2026-01-01T00:00:00Z',
      metadata: { grantId },
      vaultId,
      entryId,
      agentId,
      ...overrides,
    });

    it('attaches the decrypted reason once per grant to matching rows', async () => {
      const { actions, operation, request, client } = setup();
      mockGrantRequests(request);
      const page = await actions.attachAuditReasons({
        items: [row(), row({ id: 'audit-2', eventType: 'credential.accessed' })],
        nextCursor: null,
      }, operation);
      expect(page.items.map(item => item.reason)).toEqual(['Synthetic approved purpose', 'Synthetic approved purpose']);
      expect(request.mock.calls.filter(([path]) => path.endsWith(`/grants/${grantId}`))).toHaveLength(1);
      expect(client.getVault).toHaveBeenCalledTimes(1);
      expect(cryptoMocks.openEncryptedReason.mock.calls[0]?.[4]).toEqual({ organizationId, vaultId, entryId, grantId, agentId,
        vaultAgentMessageKeySuiteId: KEY_WRAPPER_SUITE.active });
    });

    it('keeps no reason on rows whose agent or entry differs from the grant record', async () => {
      const { actions, operation, request } = setup();
      mockGrantRequests(request);
      const page = await actions.attachAuditReasons({
        items: [
          row({ agentId: '88888888-8888-4888-8888-888888888888' }),
          row({ id: 'audit-2', entryId: '99999999-9999-4999-8999-999999999999' }),
          row({ id: 'audit-3', agentId: null }),
        ],
        nextCursor: null,
      }, operation);
      expect(page.items.map(item => item.reason)).toEqual([null, null, null]);
    });

    it('skips other events and malformed grant ids without requests and drops server-supplied reasons', async () => {
      const { actions, operation, request } = setup();
      mockGrantRequests(request);
      const page = await actions.attachAuditReasons({
        items: [row({ eventType: 'grant.revoked', reason: 'Injected text' }), row({ id: 'audit-2', metadata: { grantId: '../x' } })],
        nextCursor: null,
      }, operation);
      expect(request).not.toHaveBeenCalled();
      expect(page.items.map(item => item.reason)).toEqual([null, null]);
    });

    it('keeps the page and shows no reason when the reason proof fails', async () => {
      const { actions, operation, request } = setup();
      mockGrantRequests(request);
      cryptoMocks.openEncryptedReason.mockRejectedValueOnce(new Error('Invalid signature'));
      const page = await actions.attachAuditReasons({ items: [row()], nextCursor: null }, operation);
      expect(page.items).toEqual([{ ...row(), reason: null }]);
    });
  });

  it.each([
    ['the authenticated signing key', undefined, { agentSigningKey: null }],
    ['a complete signing key declaration', 'agentSigningKeyVersion', {}],
  ])('refuses a reason without %s', async (_name, omitted, grantChange) => {
    const { actions, operation, request } = setup();
    const encryptedReason = Object.fromEntries(Object.entries(mockGrantRequests(request)).filter(([key]) => key !== omitted));
    const respond = request.getMockImplementation()!;
    request.mockImplementation(async (path, ...rest) => {
      const value = await respond(path, ...rest);
      return path.endsWith(`/grants/${grantId}`) ? { ...value as object, encryptedReason, ...grantChange } : value;
    });
    await expect(actions.handle({ type: 'workspace/grant-reason', vaultId, grantId }, operation)).rejects.toThrow('reason-contract');
    await expect(actions.handle({ type: 'workspace/review-grant', vaultId, grantId }, operation)).rejects.toThrow('invalid');
    expect(cryptoMocks.openEncryptedReason).not.toHaveBeenCalled();
  });

  it('binds reason reads and approval to authenticated scope, reviewed revision, fields, methods and policy', async () => {
    const { actions, operation, request, client } = setup();
    const reason = mockGrantRequests(request);
    expect(await actions.handle({ type: 'workspace/grant-reason', vaultId, grantId }, operation)).toEqual({
      ok: true, data: { reason: 'Synthetic approved purpose' },
    });
    expect(client.getEntry).not.toHaveBeenCalled();
    expect(cryptoMocks.openEncryptedReason.mock.calls[0]?.[3]).toEqual({ publicKey: 'AA', keyVersion: 1, keyFingerprint: 'AA',
      current: agentSigningKey, acceptFrozenAfterRotation: true });
    expect(cryptoMocks.openEncryptedReason.mock.calls[0]?.[4]).toEqual({ organizationId, vaultId, entryId, grantId, agentId,
      vaultAgentMessageKeySuiteId: KEY_WRAPPER_SUITE.active });
    request.mockResolvedValueOnce({ id: 'different-grant', vaultId, encryptedReason: reason });
    await expect(actions.handle({ type: 'workspace/grant-reason', vaultId, grantId }, operation)).rejects.toThrow('invalid');
    cryptoMocks.openEncryptedReason.mockRejectedValueOnce(new Error('Invalid signature'));
    await expect(actions.handle({ type: 'workspace/grant-reason', vaultId, grantId }, operation)).rejects.toThrow('reason-proof');
    cryptoMocks.openEncryptedReason.mockClear();

    const approval = {
      type: 'workspace/approve-grant' as const,
      vaultId,
      grantId,
      entryId,
      revision: '4',
      methods: 4,
      fields: ['credential.password'],
      selection: 'selected' as const,
      policy: { kind: 'uses' as const, queryLimit: 3 },
    };
    expect(await actions.handle(approval, operation)).toEqual({
      ok: true,
      data: null,
    });
    expect(cryptoMocks.openEncryptedReason.mock.calls[0]?.[3]).toEqual({ publicKey: 'AA', keyVersion: 1, keyFingerprint: 'AA',
      current: agentSigningKey });
    expect(cryptoMocks.openEncryptedReason.mock.calls[0]?.[4]).toEqual({
      organizationId,
      vaultId,
      entryId,
      grantId,
      agentId,
      vaultAgentMessageKeySuiteId: KEY_WRAPPER_SUITE.active,
    });
    expect(cryptoMocks.buildCanonicalGrantEnvelope).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId,
        vaultId,
        entryId,
        grantId,
        agentId,
        entryRevision: '4',
        approvedMethods: 4,
        approvedFieldIds: ['credential.password'],
        agentKeySuiteId: KEY_WRAPPER_SUITE.active,
        recipientKeyVersion: 3,
        remainingUses: 3,
      }),
    );
    expect(request).toHaveBeenLastCalledWith(
      `/api/vaults/${vaultId}/grants/${grantId}/approve`,
      'PUT',
      expect.objectContaining({
        methods: 'Inject',
        queryLimit: 3,
        fieldSelectionMode: 'selected',
      }),
      expect.any(Function),
    );
    request.mockClear();
    cryptoMocks.openEncryptedReason.mockRejectedValue(
      new Error('Signature invalid'),
    );
    await expect(actions.handle(approval, operation)).rejects.toThrow(
      'Signature invalid',
    );
    expect(request.mock.calls.some((call) => call[1] === 'PUT')).toBe(false);
  });

  it('seals a passkey Grant only as an inject-only GrantPayload v4', async () => {
    const { actions, operation, request, client } = setup();
    mockGrantRequests(request);
    const passkeySource = { ...source, entryType: 'passkey', agentFieldAccess: {
      memberLabel: 'never', agentLabel: 'discovery', description: 'never', icon: 'never', color: 'never', entryType: 'discovery',
      'passkey.credentialId': 'onGrantRuntime', 'passkey.rpId': 'discovery', 'passkey.rpName': 'onGrantRuntime',
      'passkey.userHandle': 'onGrantRuntime', 'passkey.username': 'discovery', 'passkey.userDisplayName': 'onGrantRuntime',
      'passkey.algorithm': 'onGrantRuntime', 'passkey.privateKey': 'onGrantRuntime', 'passkey.createdAt': 'onGrantRuntime', notes: 'never' },
      content: createPasskey({ rpId: 'example.com', rpName: null, userHandle: 'AQ', username: 'ada', userDisplayName: null,
        algorithms: [-7], createdAt: null }).content };
    cryptoMocks.openCurrentMemberSecret.mockResolvedValue(passkeySource);
    client.getEntry.mockResolvedValue({ ...(await client.getEntry()), deliveryPolicy: 'injectOnly' });
    const fields = ['passkey.algorithm', 'passkey.credentialId', 'passkey.privateKey', 'passkey.rpId', 'passkey.userHandle'];
    const approve = (methods: number, selection: 'all' | 'selected') => actions.handle({ type: 'workspace/approve-grant', vaultId, grantId, entryId,
      revision: '4', methods, fields, selection, policy: { kind: 'lifetime' } }, operation);
    await expect(actions.handle({ type: 'workspace/review-grant', vaultId, grantId }, operation))
      .resolves.toMatchObject({ ok: true, data: { methods: 4, fields: fields.map(id => ({ id })) } });
    await expect(approve(4, 'selected')).rejects.toMatchObject({ code: 'invalid' });
    expect(await approve(4, 'all')).toEqual({ ok: true, data: null });
    expect(cryptoMocks.buildCanonicalGrantEnvelope).not.toHaveBeenCalled();
    expect(cryptoMocks.buildCanonicalGrantEnvelopeV4).toHaveBeenCalledWith(expect.objectContaining({
      approvedMethods: 4, approvedFieldIds: fields, deliveryPolicy: 2 }));
    client.getEntry.mockResolvedValue({ ...(await client.getEntry()), deliveryPolicy: 'standard' });
    cryptoMocks.buildCanonicalGrantEnvelopeV4.mockClear();
    await expect(approve(4, 'all')).rejects.toMatchObject({ code: 'invalid' });
    expect(cryptoMocks.buildCanonicalGrantEnvelopeV4).not.toHaveBeenCalled();
  });

  it('does not expand the methods requested by the agent', async () => {
    const { actions, operation, request } = setup();
    request.mockResolvedValue({
      id: grantId,
      vaultId,
      entryId,
      agentId,
      type: 'granular',
      methods: 'Inject',
    });
    await expect(
      actions.handle(
        {
          type: 'workspace/approve-grant',
          vaultId,
          grantId,
          entryId,
          revision: '4',
          methods: 5,
          fields: ['credential.password'],
          selection: 'selected',
          policy: { kind: 'lifetime' },
        },
        operation,
      ),
    ).rejects.toMatchObject({ code: 'invalid' });
    expect(cryptoMocks.buildCanonicalGrantEnvelope).not.toHaveBeenCalled();
  });

  it.each(['before building the envelope', 'before submitting', 'while the request layer authenticates'])('rejects an approval when a concurrent operation raises the floor %s', async (boundary) => {
    const { actions, operation, request, client, keyEpochFloor } = setup();
    mockGrantRequests(request);
    const vault = await client.getVault();
    const raise = () => keyEpochFloor.observe(userId, { ...vault, memberKeyGeneration: 2,
      currentKeyEpoch: { ...vault.currentKeyEpoch, vaultKeyVersion: 2 } }, async () => undefined);
    if (boundary === 'before submitting') {
      cryptoMocks.buildCanonicalGrantEnvelope.mockImplementationOnce(async () => { await raise(); return { ciphertext: 'synthetic' }; });
    } else if (boundary === 'while the request layer authenticates') {
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (path, method, body, beforeSend) => {
        if (method !== 'PUT') return original(path, method, body);
        await raise();
        beforeSend?.();
        return null;
      });
    } else {
      const original = request.getMockImplementation()!;
      request.mockImplementation(async (path, ...rest) => {
        if (path.endsWith(`/agents/${agentId}`)) await raise();
        return original(path, ...rest);
      });
    }
    await expect(actions.handle({ type: 'workspace/approve-grant', vaultId, grantId, entryId, revision: '4',
      methods: 4, fields: ['credential.password'], selection: 'selected', policy: { kind: 'lifetime' } }, operation))
      .rejects.toMatchObject({ code: 'decrypt-failed' });
    if (boundary === 'before building the envelope') expect(cryptoMocks.buildCanonicalGrantEnvelope).not.toHaveBeenCalled();
    const put = request.mock.calls.findIndex((call) => call[1] === 'PUT');
    expect(put === -1 || request.mock.settledResults[put]?.type === 'rejected').toBe(true);
  });

  it('keeps reviewing a grant read-only below the Vault key epoch floor', async () => {
    const { actions, operation, request, client, keyEpochFloor } = setup();
    mockGrantRequests(request);
    const vault = await client.getVault();
    await keyEpochFloor.observe(userId, { ...vault, memberKeyGeneration: 2,
      currentKeyEpoch: { ...vault.currentKeyEpoch, vaultKeyVersion: 2 } }, async () => undefined);
    await expect(actions.handle({ type: 'workspace/review-grant', vaultId, grantId }, operation))
      .resolves.toMatchObject({ ok: true, data: { reason: 'Synthetic approved purpose', revision: '4' } });
    expect(cryptoMocks.buildCanonicalGrantEnvelope).not.toHaveBeenCalled();
  });

  it('does not open a replayed older Vault key epoch to build a grant envelope', async () => {
    const { actions, operation, request, client, keyEpochFloor } = setup();
    const vault = await client.getVault();
    await keyEpochFloor.observe(userId, { ...vault, memberKeyGeneration: 2,
      currentKeyEpoch: { ...vault.currentKeyEpoch, vaultKeyVersion: 2 } }, async () => undefined);
    request.mockResolvedValue({ id: grantId, vaultId, entryId, agentId, type: 'granular', methods: 'Inject' });
    await expect(actions.handle({ type: 'workspace/approve-grant', vaultId, grantId, entryId, revision: '4',
      methods: 4, fields: ['credential.password'], selection: 'selected', policy: { kind: 'lifetime' } }, operation))
      .rejects.toMatchObject({ code: 'decrypt-failed' });
    expect(cryptoMocks.openMemberVaultProjection).not.toHaveBeenCalled();
    expect(cryptoMocks.buildCanonicalGrantEnvelope).not.toHaveBeenCalled();
    expect(request.mock.calls.some((call) => call[1] === 'PUT')).toBe(false);
  });
});

it('builds share links for the selected panel and aborts when it changes mid-operation', async () => {
  const first = setup();
  first.webUrl.mockReturnValue('https://self-hosted.example.test');
  const result = await first.actions.handle(command, first.operation);
  expect(result?.ok && result.data && 'url' in result.data && new URL(result.data.url).origin).toBe('https://self-hosted.example.test');
  const second = setup();
  second.request.mockImplementation(async path => {
    if (path.endsWith('/creation-challenge')) {
      second.webUrl.mockReturnValue('https://other.example.test');
      return { shareId, sourceRevision: '4' };
    }
    return null;
  });
  await expect(second.actions.handle(command, second.operation)).rejects.toMatchObject({ code: 'locked' });
  expect(second.request.mock.calls.some(([path]) => path.endsWith('/sharing'))).toBe(false);
});
it('refreshes an expired token once before creating a share', async () => {
  const { actions, client, session, operation } = setup();
  client.getVault.mockRejectedValueOnce(new VaultClientError('unauthorized', 'Expired'));
  session.refreshAccessToken.mockResolvedValue('renewed-token');
  expect((await actions.handle(command, operation))?.ok).toBe(true);
  expect(session.refreshAccessToken).toHaveBeenCalledOnce();
  expect(client.getVault).toHaveBeenLastCalledWith('renewed-token', vaultId, operation.signal);
  expect(client.getEntry).toHaveBeenLastCalledWith('renewed-token', vaultId, entryId, operation.signal);
});
it('never retries a direct read into a replacement session', async () => {
  const { actions, client, session, operation } = setup();
  client.getVault.mockRejectedValueOnce(new VaultClientError('unauthorized', 'Expired'));
  session.refreshAccessToken.mockImplementation(async () => {
    operation.assertCurrent = () => { throw new WorkspaceError('locked'); };
    return 'different-session-token';
  });
  await expect(actions.handle(command, operation)).rejects.toMatchObject({ code: 'locked' });
  expect(client.getVault).toHaveBeenCalledOnce();
});
