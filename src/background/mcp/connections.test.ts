import { mcpKeyHandles, openMcpTokenState, sealMcpTokenState, type McpAuth, type McpTokenStateV1 } from '@palladin/crypto';
import { generateAgentKeyPair } from '@palladin/crypto-testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CLIENT_DOCUMENT, FakeMcpProvider, ISSUER, MCP_URL } from '../../test/fake-mcp-provider';
import { FakeMcpVault } from '../../test/fake-mcp-vault';
import { ORG, VAULT } from '../../test/fake-vault-keys';
import type { WorkspaceCommand } from '../../shared/workspace/commands';
import type { McpReconnectView } from '../../shared/workspace/mcp';
import { McpActions } from '../workspace/mcp-actions';
import { takeMcpServerMaterial } from '../workspace/mcp-server';
import { McpConnections } from './connections';
import { handleMcpEdit } from './edit-actions';
import { wholeSeconds } from './oauth-client';
import type { McpPlatform } from './platform';
import { McpUpkeep } from './upkeep';
import { newKeySecret, newServerSecret, sealFirstObjects } from './vault';

vi.mock('../../shared/crypto/member-key', async () => (await import('../../test/fake-vault-keys')).memberKeyModule);
vi.mock('../vault/protocol2/vault-keys', async () => (await import('../../test/fake-vault-keys')).vaultKeysModule);

const START = Date.parse('2026-12-16T12:00:00Z');
const DAY = 24 * 60 * 60_000;
const SCOPES = ['mcp', 'offline_access', 'openid'];
let provider: FakeMcpProvider;
let vault: FakeMcpVault;
let connections: McpConnections;
let upkeep: McpUpkeep;
let granted: Set<string>;
let now: number;
let slept: number[];
let recoveryRefused: boolean;
let recoveryNote: () => Promise<void>;

beforeEach(() => {
  now = START;
  slept = [];
  provider = new FakeMcpProvider();
  granted = new Set(['https://mcp.example.com', ISSUER]);
  const platform: McpPlatform = {
    fetch: provider.fetch, clientName: 'Synthetic client', identity: () => provider.identity(),
    clock: { now: () => now, sleep: async (milliseconds, signal) => { signal.throwIfAborted(); slept.push(milliseconds); now += milliseconds; } },
    access: { contains: async origins => origins.every(origin => granted.has(origin)), onAdded: () => () => undefined, remove: async () => undefined },
  };
  const actions: McpActions = new McpActions({ data: { revealMcpServer: (...args) => vault.data.revealMcpServer(...args), refreshAfterWrite: async () => [], entryRevisionFloor: (...args) => vault.data.entryRevisionFloor(...args) },
    session: { getAccessToken: () => vault.session.getAccessToken() },
    connections: { view: target => connections.view(target), originsFor: (...args) => connections.originsFor(...args), stateOf: (...args) => connections.stateOf(...args),
      start: target => connections.start(target), confirm: target => connections.confirm(target), dismiss: target => connections.dismiss(target) }, randomUUID: () => crypto.randomUUID() });
  vault = new FakeMcpVault({ handle: (command, operation) => actions.handle(command, operation), clear: () => { actions.clear(); connections.clear(); } });
  vault.now = () => now;
  const deps = { platform, vaults: vault.vaults, data: vault.data, accessToken: () => vault.session.getAccessToken(), changed: () => undefined };
  recoveryRefused = false;
  recoveryNote = async () => undefined;
  connections = new McpConnections({ ...deps, run: work => vault.service.run(work), recovery: { refused: async () => recoveryRefused, refuse: async () => { await recoveryNote(); recoveryRefused = true; } } });
  upkeep = new McpUpkeep({ ...deps, connections, random: () => 0.5 });
});

/** A stored server whose session is alive at the provider. */
async function stored({ subject = 'synthetic-user-1' as string | null, tokens = {} as Partial<McpTokenStateV1>, auth = null as McpAuth | null } = {}) {
  const secret = newServerSecret('Analytics', { url: MCP_URL, host: 'mcp.example.com', extraHeaders: [], auth: auth ?? {
    kind: 'oauth', issuer: ISSUER, resource: MCP_URL, scopes: SCOPES, preRegisteredClient: null, subject, accountLabel: subject && 'old@example.invalid' } }, null, null);
  const entryId = await vault.addEntry(secret);
  const state: McpTokenStateV1 = { schema: 'palladin.mcp-token-state.v1', issuer: ISSUER, serverOrigin: 'https://mcp.example.com', clientId: 'old-client', clientSecret: null,
    accessToken: 'old-access', accessTokenExpiresAt: wholeSeconds(START + 3_600_000), refreshToken: 'old-refresh', refreshTokenExpiresAt: null, obtainedAt: wholeSeconds(START), scopes: SCOPES, subject, ...tokens };
  provider.startSession(state.clientId, state.accessToken, state.refreshToken);
  const objects = sealFirstObjects(takeMcpServerMaterial(secret, { organizationId: ORG, vaultId: VAULT, entryId }), { protocolVersion: '2026-07-28', tools: [], skippedToolCount: 0 }, auth ? null : state) as Record<string, never>;
  vault.servers.set(entryId, { connectionState: 'reconnectRequired', connectionReason: 'invalidGrant', lastRefreshedAt: null, autoApproveToolChanges: true, agentsCanReconnect: true,
    policyRevision: '1', policy: objects.policy!, catalogRevision: '1', catalog: objects.catalog!, proposal: null, stateRevision: auth ? null : '1', tokenState: objects.tokenState ?? null, keyEntryId: auth?.kind === 'header' ? auth.keyEntryId : null,
    stateKeyVersion: 1, stateKeyRotationRequired: false, lease: null });
  return { target: { vaultId: VAULT, entryId }, server: vault.servers.get(entryId)!, secret };
}
type Target = Awaited<ReturnType<typeof stored>>['target'];
async function send(target: Target, action: 'start' | 'state' | 'confirm' | 'dismiss') {
  const reply = await vault.service.handle({ type: 'workspace/mcp-reconnect', ...target, action } as WorkspaceCommand);
  if (!reply?.ok) throw new Error(reply?.code);
  return reply.data as McpReconnectView | null;
}
const settled = (target: Target) => vi.waitFor(() => { const view = connections.view(target); if (view?.phase === 'running') throw new Error('running'); return view; });
const reconnect = async (target: Target) => { await send(target, 'start'); return settled(target); };
const order = () => provider.requests.filter(request => request.method === 'POST').map(request => request.path);

describe('reconnecting', () => {
  it('ends the old session under the lease before it takes the new one', async () => {
    const { target, server } = await stored();
    provider.once('POST /revoke', () => { expect(server.lease).not.toBeNull(); return new Response(null, { status: 200 }); });
    await expect(reconnect(target)).resolves.toEqual({ phase: 'connected', previousSessionMayRemain: false });
    expect(order()).toEqual(['/register', '/revoke', '/token']);
    expect(provider.sent('/revoke')[0]!.body).toBe('token=old-refresh&token_type_hint=refresh_token&client_id=old-client');
    const { tokens } = await vault.read(target.entryId);
    expect(tokens).toMatchObject({ subject: 'synthetic-user-1', scopes: SCOPES });
    expect(tokens!.accessToken).toMatch(/^synthetic-access/);
    expect(server).toMatchObject({ connectionState: 'connected', stateRevision: '2', lease: null });
    expect(provider.launched[0]!.url.searchParams.get('scope')).toBe(SCOPES.join(' '));
    expect(JSON.stringify(vault.requests)).not.toContain(tokens!.accessToken);
  });

  it('says that the old session may remain when the provider does not end it', async () => {
    const { target } = await stored();
    provider.once('POST /revoke', new Response(null, { status: 503 }));
    await expect(reconnect(target)).resolves.toEqual({ phase: 'connected', previousSessionMayRemain: true });
    await expect(send(target, 'dismiss')).resolves.toBeNull();
    provider.metadata = { ...provider.metadata, revocation_endpoint: 'https://evil.example.com/revoke' };
    await expect(reconnect(target)).resolves.toMatchObject({ previousSessionMayRemain: true });
    expect(provider.requests.some(request => request.host === 'evil.example.com')).toBe(false);
  });

  it('changes nothing when the member closes the window, or another client keeps the lease', async () => {
    const { target, server } = await stored();
    provider.answer = () => null;
    await expect(reconnect(target)).resolves.toBeNull();
    provider.answer = url => url;
    server.lease = { token: 'A'.repeat(43), until: now + 10 * 60_000 };
    await expect(reconnect(target)).resolves.toEqual({ phase: 'failed', error: 'failed' });
    expect(slept.reduce((sum, value) => sum + value, 0)).toBe(60_000);
    expect(provider.sent('/revoke')).toEqual([]);
    expect(provider.sent('/token')).toEqual([]);
    expect(server.stateRevision).toBe('1');
  });

  it('asks for a new sign-in when the code is lost after the old session ended', async () => {
    const { target, server } = await stored();
    server.connectionState = 'reconnectRecommended';
    provider.once('POST /token', Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(reconnect(target)).resolves.toEqual({ phase: 'failed', error: 'failed' });
    expect(connections.stateOf(target, server)).toBe('reconnectRequired');
    expect(connections.stateOf(target, { ...server, stateRevision: '2' })).toBe('reconnectRecommended');
  });

  it('stores the first account a member signs in with, then the tokens', async () => {
    const { target, server } = await stored({ subject: null });
    await expect(reconnect(target)).resolves.toMatchObject({ phase: 'connected' });
    expect(vault.requests.filter(request => request.method === 'PUT').map(request => request.path.split('/').at(-1))).toEqual([target.entryId, 'reconnection']);
    expect(vault.sent('PUT', target.entryId)[0]!.body).toMatchObject({ resetConnection: false });
    expect((await vault.read(target.entryId)).secret.content.auth).toMatchObject({ subject: 'synthetic-user-1', accountLabel: 'synthetic@example.invalid' });
    expect(server.stateRevision).toBe('2');
  });

  it('saves only the tokens of a first account without permission to edit', async () => {
    const { target, server } = await stored({ subject: null });
    vault.permissions = 0;
    await expect(reconnect(target)).resolves.toMatchObject({ phase: 'connected' });
    expect(vault.sent('PUT', target.entryId)).toEqual([]);
    expect(server.stateRevision).toBe('2');
  });

  it('keeps scopes from growing', async () => {
    const { target, server } = await stored();
    provider.once('POST /token', () => { provider.startSession('wide', 'wide-access', 'wide-refresh');
      return Response.json({ access_token: 'wide-access', refresh_token: 'wide-refresh', token_type: 'Bearer', scope: `${SCOPES.join(' ')} admin` }); });
    await expect(reconnect(target)).resolves.toEqual({ phase: 'failed', error: 'sign-in-unsupported' });
    expect(server.stateRevision).toBe('1');
    await vi.waitFor(() => expect(provider.sent('/revoke').at(-1)?.body).toContain('wide-refresh'));
  });

  it('repeats the save until it succeeds, without a second exchange', async () => {
    const { target, server } = await stored();
    for (let count = 0; count < 4; count++) vault.before('PUT', '/reconnection', () => Response.json({}, { status: 503 }));
    await expect(reconnect(target)).resolves.toMatchObject({ phase: 'connected' });
    expect(provider.sent('/token')).toHaveLength(1);
    expect(server.stateRevision).toBe('2');
  });

  it('opens no sign-in from an answer that names another revision than the local copy', async () => {
    const { target } = await stored();
    vault.replayed.set(target.entryId, vault.detail(target.entryId));
    vault.entries.get(target.entryId)!.revision = 2n;
    await expect(reconnect(target)).resolves.toEqual({ phase: 'failed', error: 'failed' });
    expect(provider.launched).toEqual([]);
    expect(provider.requests).toEqual([]);
  });

  it('gives up the code when the server was edited while the window was open', async () => {
    const { target } = await stored();
    provider.answer = async url => {
      const entry = vault.entries.get(target.entryId)!;
      const secret = await vault.open(target.entryId) as Awaited<ReturnType<typeof stored>>['secret'];
      const moved = { ...secret, content: { ...secret.content, server: { url: 'https://other.example.com/mcp', host: 'other.example.com' }, auth: { ...secret.content.auth, resource: 'https://other.example.com/mcp' } } };
      entry.envelopes = vault.entries.get(await vault.addEntry(moved as never, target.entryId))!.envelopes;
      return url;
    };
    await expect(reconnect(target)).resolves.toEqual({ phase: 'failed', error: 'failed' });
    expect(provider.sent('/token')).toEqual([]);
    expect(provider.sent('/revoke')).toEqual([]);
  });
});

describe('signing in with another account', () => {
  beforeEach(() => { provider.subject = 'synthetic-user-2'; provider.email = 'new@example.invalid'; });

  it('stores nothing until the member confirms, then renews every Agent package', async () => {
    const { target, server } = await stored();
    const grant = await vault.addGrant(target.entryId);
    await expect(reconnect(target)).resolves.toEqual({ phase: 'account-mismatch', currentAccount: 'old@example.invalid', newAccount: 'new@example.invalid' });
    expect(server.stateRevision).toBe('1');
    expect(connections.stateOf(target, server)).toBe('reconnectRequired');
    await send(target, 'confirm');
    await expect(settled(target)).resolves.toEqual({ phase: 'connected', previousSessionMayRemain: false });
    expect(vault.requests.filter(request => request.method === 'PUT').map(request => request.path.split('/').at(-1))).toEqual([target.entryId, 'reconnection']);
    const { secret, tokens } = await vault.read(target.entryId);
    expect(secret.content.auth).toMatchObject({ subject: 'synthetic-user-2', accountLabel: 'new@example.invalid', scopes: SCOPES });
    expect(tokens).toMatchObject({ subject: 'synthetic-user-2' });
    const { payload, scope } = await vault.openPackage(grant);
    expect(payload.auth).toMatchObject({ subject: 'synthetic-user-2' });
    expect(scope).toMatchObject({ kind: 'readOnly' });
  });

  it.each([
    ['a cancellation', async (target: Target) => { await send(target, 'dismiss'); }],
    ['a refused edit', async (target: Target) => { vault.before('PUT', `/${target.entryId}`, () => Response.json({ code: 'stale-revision' }, { status: 409 })); await send(target, 'confirm'); await settled(target); }],
  ])('revokes the new tokens after %s', async (_name, end) => {
    const { target, server } = await stored();
    await reconnect(target);
    const [session] = provider.signedIn();
    await end(target);
    await vi.waitFor(() => expect(provider.sent('/revoke').at(-1)?.body).toContain(session!.refresh));
    expect(server.stateRevision).toBe('1');
    expect(connections.stateOf(target, server)).toBe('reconnectRequired');
  });

  it('is refused at once for a member who may not change the Entry', async () => {
    const { target } = await stored();
    vault.permissions = 0;
    await expect(reconnect(target)).resolves.toEqual({ phase: 'failed', error: 'account-mismatch' });
  });

  it('needs a confirmation also when a new registration names no account, and none when none was stored', async () => {
    const { target } = await stored();
    provider.once('POST /token', Response.json({ access_token: 'opaque', token_type: 'Bearer' }));
    await expect(reconnect(target)).resolves.toMatchObject({ phase: 'account-mismatch', newAccount: null });
    const unknown = await stored({ subject: null });
    await expect(reconnect(unknown.target)).resolves.toMatchObject({ phase: 'connected' });
  });

  it('revokes and forgets the waiting tokens on lock', async () => {
    const { target } = await stored();
    await reconnect(target);
    const [session] = provider.signedIn();
    vault.lock();
    await vi.waitFor(() => expect(provider.sent('/revoke').at(-1)?.body).toContain(session!.refresh));
    expect(connections.view(target)).toBeNull();
    await expect(send(target, 'confirm')).rejects.toThrow('locked');
  });
});

describe('upkeep after an unlock', () => {
  const run = () => vault.service.run(operation => upkeep.run(operation));
  const old = { obtainedAt: wholeSeconds(START - 8 * DAY), accessTokenExpiresAt: wholeSeconds(START - 7 * DAY) };
  async function connected(tokens: Partial<McpTokenStateV1>) {
    const result = await stored({ tokens });
    result.server.connectionState = 'connected';
    return result;
  }

  it('renews a sign-in nobody used for a week, once, after a random delay', async () => {
    const { target, server } = await connected(old);
    const fresh = await connected({ obtainedAt: wholeSeconds(START - 6 * DAY) });
    await run();
    expect(slept[0]).toBe(30_000);
    expect(provider.sent('/token')).toHaveLength(1);
    expect((await vault.read(target.entryId)).tokens).toMatchObject({ subject: 'synthetic-user-1', clientId: 'old-client', obtainedAt: wholeSeconds(START + 30_000) });
    expect(server.stateRevision).toBe('2');
    expect(fresh.server.stateRevision).toBe('1');
    await run();
    expect(provider.sent('/token')).toHaveLength(1);
  });

  it('renews after half of a known life', async () => {
    await connected({ obtainedAt: wholeSeconds(START - 2 * DAY), refreshTokenExpiresAt: wholeSeconds(START + DAY) });
    await connected({ obtainedAt: wholeSeconds(START - 2 * DAY), refreshTokenExpiresAt: wholeSeconds(START + 3 * DAY) });
    await run();
    expect(provider.sent('/token')).toHaveLength(1);
  });

  it('sends no token without access to the provider, and leaves a held lease alone', async () => {
    const { server } = await connected(old);
    granted.delete(ISSUER);
    await run();
    granted.add(ISSUER);
    server.lease = { token: 'A'.repeat(43), until: now + DAY };
    await run();
    expect(provider.sent('/token')).toEqual([]);
  });

  it('repeats an unknown outcome once after 30 s, and only when the access token is gone', async () => {
    const alive = await connected({ ...old, accessTokenExpiresAt: wholeSeconds(START + DAY) });
    provider.once('POST /token', new Response(null, { status: 502 }));
    await run();
    expect(provider.sent('/token')).toHaveLength(1);
    expect(connections.stateOf(alive.target, alive.server)).toBe('connected');
    vault.servers.delete(alive.target.entryId);
    const { target, server } = await connected(old);
    for (let count = 0; count < 2; count++) provider.once('POST /token', new Response(null, { status: 502 }));
    await run();
    expect(provider.sent('/token')).toHaveLength(3);
    expect(connections.stateOf(target, server)).toBe('reconnectRequired');
  });

  it('shows Reconnect when the provider has ended the sign-in', async () => {
    const { target, server } = await connected(old);
    provider.once('POST /token', Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await run();
    expect(connections.stateOf(target, server)).toBe('reconnectRequired');
    await expect(vault.service.handle({ type: 'workspace/mcp-servers' })).resolves.toEqual({ ok: true, data: { reconnectRequired: [target] } });
  });

  describe('of a sign-in reported as lost', () => {
    const launches = () => provider.launched.length;
    beforeEach(() => { vault.clientMetadataUrl = CLIENT_DOCUMENT; });
    /** The provider no longer accepts the stored tokens. */
    const ended = (extra: Parameters<typeof stored>[0] = {}) => stored({ ...extra, tokens: { refreshToken: 'ended-refresh', ...extra.tokens } }).then(result => { provider.endSession('ended-refresh'); return result; });

    it('keeps a session that still works, whatever was reported', async () => {
      const { target, server } = await stored();
      provider.subject = 'synthetic-user-2';
      await run();
      expect(launches()).toBe(0);
      expect(provider.sent('/revoke')).toEqual([]);
      expect(vault.sent('PUT', '/token-state')).toHaveLength(1);
      expect(vault.sent('PUT', '/reconnection')).toEqual([]);
      expect((await vault.read(target.entryId)).tokens).toMatchObject({ clientId: 'old-client', subject: 'synthetic-user-1' });
      expect(server.stateRevision).toBe('2');
    });

    it('stops for good when this Palladin server cannot store the renewed tokens', async () => {
      const { target, server } = await stored();
      vault.before('PUT', '/token-state', () => Response.json({ code: 'mcp-reconnect-required' }, { status: 409 }));
      await run();
      expect(recoveryRefused).toBe(true);
      // The renewed tokens are revoked; only the used-up old pair remains known to the provider.
      await vi.waitFor(() => expect(provider.signedIn().map(session => session.access)).toEqual(['old-access']));
      await run();
      await run();
      expect(provider.sent('/token')).toHaveLength(1);
      expect(launches()).toBe(0);
      expect(server.stateRevision).toBe('1');
      expect(connections.stateOf(target, server)).toBe('reconnectRequired');
    });

    it('revokes the renewed tokens before it notes the refusal, also when the note fails', async () => {
      await stored();
      vault.before('PUT', '/token-state', () => Response.json({ code: 'mcp-reconnect-required' }, { status: 409 }));
      let revokedFirst = false;
      recoveryNote = async () => { revokedFirst = provider.sent('/revoke').length === 1; throw new Error('storage unavailable'); };
      await run();
      expect(revokedFirst).toBe(true);
      expect(provider.signedIn().map(session => session.access)).toEqual(['old-access']);
    });

    it('signs in again as the stored account once the provider refused the tokens', async () => {
      const { server } = await ended();
      await run();
      expect(provider.launched[0]).toMatchObject({ interactive: false });
      expect(provider.launched[0]!.url.searchParams.get('prompt')).toBe('none');
      expect(server).toMatchObject({ connectionState: 'connected', stateRevision: '2' });
    });

    it.each([
      ['another account', () => { provider.subject = 'synthetic-user-2'; }],
      ['an account without a name', () => { provider.accountless = true; }],
    ])('refuses %s without asking and revokes its tokens', async (_name, change) => {
      const { target, server } = await ended();
      change();
      await run();
      expect(launches()).toBe(1);
      expect(server.stateRevision).toBe('1');
      expect(connections.view(target)).toBeNull();
      await vi.waitFor(() => expect(provider.sent('/revoke')).toHaveLength(1));
      expect(provider.signedIn()).toEqual([]);
    });

    it('does not try without a stored account, the metadata document or access to the provider', async () => {
      await ended({ subject: null });
      await run();
      vault.servers.clear();
      await ended();
      vault.clientMetadataUrl = null;
      await run();
      vault.clientMetadataUrl = CLIENT_DOCUMENT;
      granted.delete(ISSUER);
      await run();
      expect(launches()).toBe(0);
    });

    it.each([['an unknown outcome', new Response(null, { status: 502 })], ['another refusal', Response.json({ error: 'invalid_client' }, { status: 400 })]])('stops after %s of the refresh', async (_name, answer) => {
      const { server } = await stored();
      provider.once('POST /token', answer);
      await run();
      expect(launches()).toBe(0);
      expect(provider.sent('/token')).toHaveLength(1);
      expect(server.stateRevision).toBe('1');
    });

    it('waits for an access token without a refresh token to expire', async () => {
      const { server } = await stored({ tokens: { refreshToken: null } });
      await run();
      expect(launches()).toBe(0);
      now = START + DAY;
      await run();
      expect(launches()).toBe(1);
      expect(server.connectionState).toBe('connected');
    });

    it('leaves every other reason to the member', async () => {
      const { server } = await ended();
      server.connectionReason = 'configurationChanged';
      await run();
      expect(provider.requests).toEqual([]);
    });
  });

  it('sends no old token again when the lease brings a newer state', async () => {
    const { server } = await connected(old);
    provider.once('POST /token', () => { server.stateRevision = '2'; return new Response(null, { status: 502 }); });
    await run();
    expect(provider.sent('/token')).toHaveLength(1);
  });

  it('replaces the state and policy keys and gives every remaining Agent a new package', async () => {
    const { target, server, secret } = await connected({});
    const grant = await vault.addGrant(target.entryId);
    server.stateKeyRotationRequired = true;
    await vault.service.run(operation => upkeep.rotateStateKey(target, operation));
    expect(server).toMatchObject({ stateKeyRotationRequired: false, stateKeyVersion: 2, policyRevision: '2', stateRevision: '2' });
    const after = await vault.read(target.entryId);
    expect(after.secret.content.catalogKey).toEqual(secret.content.catalogKey);
    expect(after.secret.content.stateKey.value).not.toBe(secret.content.stateKey.value);
    expect(after.secret.content.policyKey.value).not.toBe(secret.content.policyKey.value);
    expect(after.tokens).toMatchObject({ accessToken: 'old-access', refreshToken: 'old-refresh' });
    const { payload, scope } = await vault.openPackage(grant);
    expect(payload.stateKey).toEqual(after.secret.content.stateKey);
    expect(scope).toMatchObject({ kind: 'readOnly' });
    // What a former Agent holds opens nothing that is stored now.
    expect(() => openMcpTokenState(mcpKeyHandles(secret.content).stateKey, { organizationId: ORG, ...target, stateRevision: '2', stateKeyVersion: 2, issuer: ISSUER, serverOrigin: 'https://mcp.example.com' }, server.tokenState!)).toThrow();
  });

  it('after a revocation seals the new keys for the remaining Agent and nothing for the revoked one', async () => {
    const { target, server } = await connected({});
    const remaining = await vault.addGrant(target.entryId);
    const revoked = await vault.addGrant(target.entryId);
    vault.grants.splice(vault.grants.indexOf(revoked), 1);
    server.stateKeyRotationRequired = true;
    await vault.service.run(operation => upkeep.rotateStateKey(target, operation));
    const after = await vault.read(target.entryId);
    expect((await vault.openPackage(remaining)).payload.stateKey).toEqual(after.secret.content.stateKey);
    expect(vault.sent('POST', '/state-key-rotation')[0]).toMatchObject({ body: { update: { mcpGrantPackages: [{ package: { grantId: remaining.grantId } }] } } });
    expect(revoked).toMatchObject({ package: null, packageRevision: 1n });
  });

  it('seals nothing for an access revoked here, even while the server still lists it, until its own rotation', async () => {
    const { target } = await connected({});
    const kept = await vault.addGrant(target.entryId);
    const revoked = await vault.addGrant(target.entryId);
    vault.listsRevoked = true;
    const revoke = { type: 'workspace/revoke-grant', vaultId: VAULT, grantId: revoked.grantId, mcpEntryId: target.entryId } as WorkspaceCommand;
    const edit = { vaults: vault.vaults, flow: {} as never, data: vault.data, accessToken: () => vault.session.getAccessToken(), changed: () => undefined };
    await vault.service.run(operation => handleMcpEdit(edit, revoke, operation));
    expect([...vault.ended.keys()]).toEqual([revoked.grantId]);
    expect(revoked.revoked).toBe(true);

    await vault.service.run(operation => vault.vaults.open(VAULT, operation, async open => {
      const current = await open.readServer(target.entryId);
      const update = await open.sealUpdate(current, { ...current.secret, memberLabel: 'Renamed' });
      await operation.request(`/api/vaults/${VAULT}/mcp-servers/${target.entryId}`, 'PUT', { update, resetConnection: false });
      await expect(open.sealScopeChange(await open.readServer(target.entryId), revoked.grantId, { kind: 'all' })).rejects.toMatchObject({ code: 'conflict' });
    }));
    expect(vault.sent('PUT', target.entryId)[0]!.body.update.mcpGrantPackages.map((item: { package: { grantId: string } }) => item.package.grantId)).toEqual([kept.grantId]);

    await vault.service.run(operation => upkeep.rotateStateKey(target, operation));
    expect(vault.sent('POST', '/state-key-rotation')[0]!.body.update.mcpGrantPackages.map((item: { package: { grantId: string } }) => item.package.grantId)).toEqual([kept.grantId]);
    expect(revoked).toMatchObject({ package: null, packageRevision: 1n });
    expect(vault.ended.size).toBe(0);
  });

  it('keeps resealing an access whose revocation the server refused, and one whose answer was lost stays out', async () => {
    const { target } = await connected({});
    const grant = await vault.addGrant(target.entryId);
    const edit = { vaults: vault.vaults, flow: {} as never, data: vault.data, accessToken: () => vault.session.getAccessToken(), changed: () => undefined };
    const revoke = (operation: Parameters<Parameters<typeof vault.service.run>[0]>[0]) =>
      handleMcpEdit(edit, { type: 'workspace/revoke-grant', vaultId: VAULT, grantId: grant.grantId, mcpEntryId: target.entryId }, operation);
    vault.before('DELETE', `/grants/${grant.grantId}`, () => Response.json({ code: 'forbidden' }, { status: 403 }));
    await expect(vault.service.run(revoke)).rejects.toMatchObject({ httpStatus: 403 });
    expect(vault.ended.size).toBe(0);
    expect(grant.revoked).toBeUndefined();
    vault.before('DELETE', `/grants/${grant.grantId}`, () => { throw new TypeError('Failed to fetch'); });
    await expect(vault.service.run(revoke)).rejects.toThrow();
    expect([...vault.ended.keys()]).toEqual([grant.grantId]);
  });

  it('rotates after an unlock only for a member with both permissions', async () => {
    const { target, server } = await connected({});
    const grant = await vault.addGrant(target.entryId);
    server.stateKeyRotationRequired = true;
    vault.permissions = 8;
    await run();
    expect(vault.sent('POST', '/state-key-rotation')).toEqual([]);
    vault.permissions = 8 | 32;
    await run();
    expect(server).toMatchObject({ stateKeyRotationRequired: false, stateKeyVersion: 2 });
    expect((await vault.openPackage(grant)).scope).toMatchObject({ recipient: { agentId: grant.agentId }, stateKeyVersion: 2 });
  });

  it('rotates nothing after an unlock for an Agent whose key changed', async () => {
    const { target, server } = await connected({});
    const grant = await vault.addGrant(target.entryId);
    server.stateKeyRotationRequired = true;
    grant.agent = generateAgentKeyPair();
    await run();
    expect(vault.sent('POST', '/state-key-rotation')).toEqual([]);
    expect(server.stateKeyRotationRequired).toBe(true);
  });

  it('ignores a lost race of a rotation', async () => {
    const { target, server } = await connected({});
    server.stateKeyRotationRequired = true;
    vault.before('POST', '/state-key-rotation', () => { server.policyRevision = '9'; return undefined; });
    await expect(vault.service.run(operation => upkeep.rotateStateKey(target, operation))).rejects.toThrow();
    expect(server.stateKeyRotationRequired).toBe(true);
  });

  it('brings the local copy up to date before it reads anything', async () => {
    const { target, server } = await connected(old);
    vault.localRevisions.set(target.entryId, '0');
    vault.data.refreshAfterWrite = async () => { vault.localRevisions.clear(); return []; };
    await run();
    expect(server.stateRevision).toBe('2');
  });

  it('rotates nothing from an answer that names an older server revision than the local copy', async () => {
    const keyEntryId = await vault.addEntry(newKeySecret('Key', 'first-value'));
    const { target, server } = await stored({ auth: { kind: 'header', headerName: 'X-Api-Key', prefix: '', keyEntryId } });
    const grant = await vault.addGrant(target.entryId);
    vault.replayed.set(target.entryId, vault.detail(target.entryId));
    vault.entries.get(target.entryId)!.revision = 2n;
    vault.entries.get(keyEntryId)!.revision = 2n;
    server.stateKeyRotationRequired = true;
    await vault.service.run(operation => upkeep.rotateStateKey(target, operation)).catch(() => undefined);
    expect(vault.sent('POST', '/state-key-rotation')).toEqual([]);
    expect(grant.package).toBeNull();
  });

  it('signs nothing unattended when the API and the local copy disagree about a revision', async () => {
    const { target, server } = await connected({});
    await vault.addGrant(target.entryId);
    server.stateKeyRotationRequired = true;
    vault.localRevisions.set(target.entryId, '2');
    await vault.service.run(operation => upkeep.rotateStateKey(target, operation)).catch(() => undefined);
    expect(vault.sent('POST', '/state-key-rotation')).toEqual([]);
  });

  it('does not rotate a token state that belongs to another sign-in', async () => {
    const { target, server, secret } = await connected({});
    server.stateKeyRotationRequired = true;
    const { tokens } = await vault.read(target.entryId);
    server.tokenState = sealMcpTokenState(mcpKeyHandles(secret.content).stateKey, { organizationId: ORG, ...target, stateRevision: '1', stateKeyVersion: 1 }, { ...tokens!, serverOrigin: 'https://other.example.com' });
    await vault.service.run(operation => upkeep.rotateStateKey(target, operation)).catch(() => undefined);
    expect(vault.sent('POST', '/state-key-rotation')).toEqual([]);
  });

  it('stops on lock', async () => {
    const { server } = await connected(old);
    vault.before('GET', '/mcp-servers', () => { vault.lock(); return undefined; });
    await expect(run()).rejects.toMatchObject({ code: 'locked' });
    expect(server.stateRevision).toBe('1');
    expect(provider.requests).toEqual([]);
  });
});
