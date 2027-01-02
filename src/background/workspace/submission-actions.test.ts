import { buildAgentSubmission } from '@palladin/crypto-testing';
import {
  buildApproverKeySetChange, encodeBase64Url, generateRecipientKeyPairHandle, KEY_WRAPPER_SUITE, RECIPIENT_KEY_KIND,
  recipientFingerprint, type ApproverKeyWrap, type OrganizationApproverManifest, type SigningKeyPublication,
} from '@palladin/crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemberKey } from '../../shared/crypto/member-key';
import type { WorkspaceCommand } from '../../shared/workspace/commands';
import { VaultKeyEpochFloor } from '../vault/protocol2/key-epoch-floor';
import type { WorkspaceOperation } from './service';
import { SubmissionActions } from './submission-actions';

// Submission verification and decryption run in the real core; only Vault sealing is replaced.
const vaultCrypto = vi.hoisted(() => ({
  openMemberVaultProjection: vi.fn(), openVaultDiscoveryKey: vi.fn(), openCurrentMemberSecret: vi.fn(),
  sealCurrentCanonicalEntry: vi.fn(), buildCanonicalGrantEnvelopeV3: vi.fn(),
}));
const core = vi.hoisted(() => ({ openSubmissionAsApprover: vi.fn() }));
vi.mock('@palladin/crypto', async original => {
  const real = await original<typeof import('@palladin/crypto')>();
  core.openSubmissionAsApprover.mockImplementation(real.openSubmissionAsApprover);
  return {
    ...real,
    openSubmissionAsApprover: core.openSubmissionAsApprover,
    openCurrentMemberSecret: vaultCrypto.openCurrentMemberSecret,
    sealCurrentCanonicalEntry: vaultCrypto.sealCurrentCanonicalEntry,
    buildCanonicalGrantEnvelopeV3: vaultCrypto.buildCanonicalGrantEnvelopeV3,
  };
});
vi.mock('../../shared/crypto/member-key', () => ({ openMemberVaultProjection: vaultCrypto.openMemberVaultProjection }));
vi.mock('../vault/protocol2/vault-keys', () => ({ openVaultDiscoveryKey: vaultCrypto.openVaultDiscoveryKey }));

const ORG = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const AGENT = '77777777-7777-4777-8777-777777777777';
const VAULT = '11111111-1111-4111-8111-111111111111';
const ENTRY = '22222222-2222-4222-8222-222222222222';
const NEW_ID = '55555555-5555-4555-8555-555555555555';
const UPDATE_ID = '66666666-6666-4666-8666-666666666666';
const PASSWORD = 'review-only-password';
const token = (org: string) => `h.${Buffer.from(JSON.stringify({ org_id: org })).toString('base64url')}.s`;

let memberKey: MemberKey;
let keySet: { manifest: OrganizationApproverManifest; wraps: ApproverKeyWrap[] };
const built = new Map<string, { submission: Record<string, unknown>; agentSigningKey: SigningKeyPublication }>();

beforeAll(async () => {
  const pair = await generateRecipientKeyPairHandle();
  expect(pair.keySuiteId).toBe(KEY_WRAPPER_SUITE.active);
  memberKey = { memberKeyVersion: 2, privateKey: pair.privateKey };
  keySet = await buildApproverKeySetChange({
    kind: 'bootstrap', organizationId: ORG, memberId: USER, memberKey: { keySuiteId: pair.keySuiteId, privateKey: pair.privateKey },
    challenge: { issuedAt: '2026-12-01T08:00:00Z', approverSetRevision: '1', approvers: [{
      memberId: USER, memberKeyVersion: 2, memberPublicKey: encodeBase64Url(pair.publicKey), memberKeySuiteId: pair.keySuiteId, hasWrap: false,
      memberKeyFingerprint: recipientFingerprint({ keySuiteId: pair.keySuiteId, keyKind: RECIPIENT_KEY_KIND.memberEncryption, publicKey: pair.publicKey }),
    }] },
  });
  built.set(NEW_ID, buildAgentSubmission({ organizationId: ORG, submissionId: NEW_ID, agentId: AGENT, submissionKind: 1, entryType: 1,
    target: { kind: 'new', suggestedVaultId: VAULT }, approverManifest: keySet.manifest, label: 'Example',
    payload: { username: 'alice@example.invalid', password: PASSWORD, url: 'https://example.invalid/login' } }));
  built.set(UPDATE_ID, buildAgentSubmission({ organizationId: ORG, submissionId: UPDATE_ID, agentId: AGENT, submissionKind: 2, entryType: 1,
    target: { kind: 'update', vaultId: VAULT, entryId: ENTRY, expectedEntryRevision: '4' }, approverManifest: keySet.manifest,
    payload: { password: PASSWORD } }));
});

const vault = { id: VAULT, organizationId: ORG, memberKeyGeneration: 3, currentKeyEpoch: { vaultKeyVersion: 1, vdkVersion: 1 } };
const current = { schema: 'palladin.member-secret.v1', entryType: 'credential', memberLabel: 'Existing', agentLabel: 'Existing',
  discoverable: true, description: null, icon: null, color: null, agentFieldAccess: { 'credential.password': 'onGrantValue' },
  content: { username: 'alice', password: 'old-password', url: null, urlDomain: null, totp: null, notes: null, customFields: [] } };

describe('agent submission review in the worker', () => {
  let actions: SubmissionActions;
  let session: { org: string; key: MemberKey | null };
  let routes: Record<string, unknown>;
  const posted: { path: string; body?: object }[] = [];
  const client = { listVaults: vi.fn(), getVault: vi.fn(), getEntry: vi.fn(), issueEntryCreationChallenge: vi.fn(), resolveWebsiteIcon: vi.fn() };
  const writer = { prepareEntryUpdate: vi.fn() };
  const operation: WorkspaceOperation = {
    signal: new AbortController().signal,
    assertCurrent: () => undefined,
    request: async (path, method, body) => {
      if (method !== 'GET') { posted.push({ path, ...(body ? { body } : {}) }); return null; }
      const route = Object.keys(routes).find(prefix => path.startsWith(prefix));
      if (!route) throw new Error(`Unexpected ${path}`);
      return routes[route];
    },
  };
  const run = (command: WorkspaceCommand) => actions.handle(command, operation);

  beforeEach(() => {
    vi.clearAllMocks();
    posted.length = 0;
    session = { org: ORG, key: memberKey };
    routes = {
      '/api/submissions?state=pending': { items: [{ submissionId: NEW_ID, agentId: AGENT }, { submissionId: UPDATE_ID, agentId: AGENT }] },
      [`/api/submissions/${NEW_ID}`]: built.get(NEW_ID),
      [`/api/submissions/${UPDATE_ID}`]: built.get(UPDATE_ID),
      '/api/approver-keys': { status: 'ready', manifest: keySet.manifest, myWraps: keySet.wraps },
      '/api/grants?': { items: [], nextCursor: null },
      [`/api/agents/${AGENT}`]: { agentId: AGENT, status: 'active', publicKey: 'agent-key', keySuiteId: 'suite', recipientKeyVersion: 5 },
    };
    client.listVaults.mockResolvedValue([{ id: VAULT }]);
    client.getVault.mockResolvedValue(vault);
    client.getEntry.mockResolvedValue({ organizationId: ORG, vaultId: VAULT, id: ENTRY, currentRevision: '4', entryKey: {}, memberSecret: {} });
    client.issueEntryCreationChallenge.mockResolvedValue(ENTRY);
    client.resolveWebsiteIcon.mockResolvedValue(null);
    vaultCrypto.openMemberVaultProjection.mockResolvedValue({ vaultKey: { free: vi.fn() }, metadata: { name: 'Work' } });
    vaultCrypto.openVaultDiscoveryKey.mockReturnValue({ free: vi.fn() });
    vaultCrypto.openCurrentMemberSecret.mockResolvedValue(current);
    vaultCrypto.sealCurrentCanonicalEntry.mockResolvedValue({ entryKey: 'sealed-key', memberSecret: 'sealed-secret' });
    vaultCrypto.buildCanonicalGrantEnvelopeV3.mockResolvedValue('grant-envelope');
    writer.prepareEntryUpdate.mockResolvedValue({ vaultId: VAULT, entryId: ENTRY, baseRevision: '4', memberSecret: 'sealed-update' });
    actions = new SubmissionActions({
      client, writer, data: { refreshAfterWrite: vi.fn().mockResolvedValue([]) }, keyEpochFloor: new VaultKeyEpochFloor(),
      randomUUID: () => '88888888-8888-4888-8888-888888888888',
      session: {
        getMemberKey: () => session.key, getUserId: async () => USER,
        getAccessToken: async () => token(session.org), refreshAccessToken: async () => token(session.org),
      },
    });
  });

  it('verifies a pending submission and withholds its secret until an explicit reveal', async () => {
    const reply = await run({ type: 'workspace/review-submission', submissionId: NEW_ID });
    expect(reply).toMatchObject({ ok: true, data: { kind: 'new', label: 'Example', content: {
      username: 'alice@example.invalid', urlDomain: 'example.invalid', hasPassword: true }, vaults: [{ id: VAULT, name: 'Work' }] } });
    expect(JSON.stringify(reply)).not.toContain(PASSWORD);
    await expect(run({ type: 'workspace/submission-field', submissionId: NEW_ID, fieldId: 'password' }))
      .resolves.toEqual({ ok: true, data: { value: PASSWORD } });
  });

  it('drops reviewed plaintext on lock and after a member key change', async () => {
    await run({ type: 'workspace/review-submission', submissionId: NEW_ID });
    actions.clear();
    await expect(run({ type: 'workspace/submission-field', submissionId: NEW_ID, fieldId: 'password' })).rejects.toMatchObject({ code: 'locked' });
    await run({ type: 'workspace/review-submission', submissionId: NEW_ID });
    session.key = { ...memberKey };
    await expect(run({ type: 'workspace/submission-field', submissionId: NEW_ID, fieldId: 'password' })).rejects.toMatchObject({ code: 'locked' });
  });

  it.each([
    ['a Deny', () => run({ type: 'workspace/deny-submission', submissionId: NEW_ID })],
    ['a lock', async () => { actions.clear(); }],
  ])('never caches plaintext from a review that finishes after %s', async (_case, interrupt) => {
    let finishIcon!: (icon: null) => void;
    client.resolveWebsiteIcon.mockReturnValueOnce(new Promise(resolve => { finishIcon = resolve; }));
    const review = run({ type: 'workspace/review-submission', submissionId: NEW_ID });
    await vi.waitFor(() => expect(client.resolveWebsiteIcon).toHaveBeenCalled());
    await interrupt();
    finishIcon(null);
    await expect(review).rejects.toMatchObject({ code: 'submission-decided' });
    await expect(run({ type: 'workspace/submission-field', submissionId: NEW_ID, fieldId: 'password' })).rejects.toMatchObject({ code: 'locked' });
  });

  it('keeps the verified review revealable after a failed approval and drops it after a successful one', async () => {
    await run({ type: 'workspace/review-submission', submissionId: UPDATE_ID });
    client.getEntry.mockResolvedValueOnce({ organizationId: ORG, vaultId: VAULT, id: ENTRY, currentRevision: '5', entryKey: {}, memberSecret: {} });
    await expect(run({ type: 'workspace/approve-submission', mode: 'update', submissionId: UPDATE_ID })).rejects.toMatchObject({ code: 'stale-target' });
    await expect(run({ type: 'workspace/submission-field', submissionId: UPDATE_ID, fieldId: 'password' }))
      .resolves.toEqual({ ok: true, data: { value: PASSWORD } });
    routes['/api/grants?'] = { items: [{ agentId: AGENT, vaultId: VAULT, type: 'full', entryScopes: [] }], nextCursor: null };
    await run({ type: 'workspace/approve-submission', mode: 'update', submissionId: UPDATE_ID });
    await expect(run({ type: 'workspace/submission-field', submissionId: UPDATE_ID, fieldId: 'password' })).rejects.toMatchObject({ code: 'locked' });
  });

  it.each([
    ['another organization in the session token', 'approver-keys', () => { session.org = '99999999-9999-4999-8999-999999999999'; }],
    ['another Agent in the pending list', 'unverified', () => {
      routes['/api/submissions?state=pending'] = { items: [{ submissionId: NEW_ID, agentId: '99999999-9999-4999-8999-999999999999' }] };
    }],
  ])('refuses to open a submission bound to %s', async (_case, code, arrange) => {
    arrange();
    await expect(run({ type: 'workspace/review-submission', submissionId: NEW_ID })).rejects.toMatchObject({ code });
    await expect(run({ type: 'workspace/submission-field', submissionId: NEW_ID, fieldId: 'password' })).rejects.toMatchObject({ code: 'locked' });
  });

  it('fails closed without served approver keys or a pending listing', async () => {
    routes['/api/approver-keys'] = { status: 'absent', manifest: null, myWraps: null };
    await expect(run({ type: 'workspace/review-submission', submissionId: NEW_ID })).rejects.toMatchObject({ code: 'approver-keys' });
    routes['/api/submissions?state=pending'] = { items: [] };
    await expect(run({ type: 'workspace/review-submission', submissionId: NEW_ID })).rejects.toMatchObject({ code: 'submission-decided' });
  });

  it.each([
    [false, { items: [], nextCursor: null }],
    [true, { items: [{ agentId: AGENT, vaultId: VAULT, type: 'full', entryScopes: [] }], nextCursor: null }],
  ])('approves as a new Entry with a default Inject grant unless the Agent is covered (covered=%s)', async (covered, grants) => {
    routes['/api/grants?'] = grants;
    await expect(run({ type: 'workspace/approve-submission', mode: 'new', submissionId: NEW_ID, vaultId: VAULT, label: ' Renamed ' }))
      .resolves.toEqual({ ok: true, data: { vaultId: VAULT, entryId: ENTRY } });
    expect(vaultCrypto.sealCurrentCanonicalEntry.mock.calls[0]![1]).toMatchObject({ memberLabel: 'Renamed',
      content: { username: 'alice@example.invalid', password: PASSWORD, urlDomain: 'example.invalid' } });
    expect(posted).toEqual([{ path: `/api/submissions/${NEW_ID}/approve-new`, body: {
      submissionId: NEW_ID, vaultId: VAULT,
      entry: { vaultId: VAULT, entryId: ENTRY, deliveryPolicy: 'standard', entryKey: 'sealed-key', memberSecret: 'sealed-secret' },
      ...(covered ? {} : { grant: { grantId: '88888888-8888-4888-8888-888888888888', vaultId: VAULT, entryId: ENTRY, agentId: AGENT,
        grantEntry: 'grant-envelope', fieldSelectionMode: 'all', methods: 'Inject' } }),
    } }]);
    expect(vaultCrypto.buildCanonicalGrantEnvelopeV3).toHaveBeenCalledTimes(covered ? 0 : 1);
  });

  it('reviews and saves a v4 address that is not a website without looking up its icon', async () => {
    const url = 'ssh://deploy@build.example.invalid:22';
    const payload = { schema: 'palladin.agent-submission-payload.v4', identity: { entryType: 1 }, label: 'Build',
      content: { username: 'deploy', password: PASSWORD, url } };
    core.openSubmissionAsApprover.mockResolvedValueOnce(payload).mockResolvedValueOnce(payload);
    await expect(run({ type: 'workspace/review-submission', submissionId: NEW_ID })).resolves.toMatchObject({
      data: { canCreate: true, icon: null, content: { url, urlDomain: null } } });
    await run({ type: 'workspace/approve-submission', mode: 'new', submissionId: NEW_ID, vaultId: VAULT, label: 'Build' });
    expect(vaultCrypto.sealCurrentCanonicalEntry.mock.calls[0]![1]).toMatchObject({ content: { url, urlDomain: null, password: PASSWORD } });
    expect(client.resolveWebsiteIcon).not.toHaveBeenCalled();
  });

  it('merges only the proposed password into the signed target revision', async () => {
    routes['/api/grants?'] = { items: [{ agentId: AGENT, vaultId: VAULT, type: 'granular', entryId: ENTRY, entryScopes: [] }], nextCursor: null };
    await run({ type: 'workspace/approve-submission', mode: 'update', submissionId: UPDATE_ID });
    expect(writer.prepareEntryUpdate.mock.calls[0]![3]).toEqual({ ...current, content: { ...current.content, password: PASSWORD } });
    expect(posted).toEqual([{ path: `/api/submissions/${UPDATE_ID}/approve-update`, body: {
      submissionId: UPDATE_ID, entry: { vaultId: VAULT, entryId: ENTRY, baseRevision: '4', memberSecret: 'sealed-update' } } }]);
  });

  it('refuses a moved target or a Vault outside the session organization before sealing', async () => {
    client.getEntry.mockResolvedValueOnce({ organizationId: ORG, vaultId: VAULT, id: ENTRY, currentRevision: '5', entryKey: {}, memberSecret: {} });
    await expect(run({ type: 'workspace/approve-submission', mode: 'update', submissionId: UPDATE_ID })).rejects.toMatchObject({ code: 'stale-target' });
    client.getVault.mockResolvedValueOnce({ ...vault, organizationId: '99999999-9999-4999-8999-999999999999' });
    await expect(run({ type: 'workspace/approve-submission', mode: 'new', submissionId: NEW_ID, vaultId: VAULT, label: 'Example' }))
      .rejects.toMatchObject({ code: 'invalid' });
    expect(vaultCrypto.sealCurrentCanonicalEntry).not.toHaveBeenCalled();
    expect(writer.prepareEntryUpdate).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });
});
