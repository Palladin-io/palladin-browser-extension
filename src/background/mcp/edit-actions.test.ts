import { generateAgentKeyPair } from '@palladin/crypto-testing';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { FakeMcpProvider, ISSUER, MCP_URL } from '../../test/fake-mcp-provider';
import { FakeMcpVault } from '../../test/fake-mcp-vault';
import { VAULT } from '../../test/fake-vault-keys';
import type { WorkspaceCommand } from '../../shared/workspace/commands';
import { handleMcpAdd } from './add-actions';
import { McpAddFlow } from './add-flow';
import { McpConnections } from './connections';
import { handleMcpEdit } from './edit-actions';
import { handleEntryEdit } from '../workspace/entry-edit-actions';
import type { McpPlatform } from './platform';
import { newKeySecret } from './vault';
import { generateMcpKeys, type McpObjectEnvelope, type sealMcpAccessPackage } from '@palladin/crypto';
import type { McpMemberSecret } from '../vault/protocol2/service';

vi.mock('../../shared/crypto/member-key', async () => (await import('../../test/fake-vault-keys')).memberKeyModule);
vi.mock('../vault/protocol2/vault-keys', async () => (await import('../../test/fake-vault-keys')).vaultKeysModule);

const KEY = 'synthetic-key-value';
const NEW_URL = 'https://new.example.com/mcp';
let provider: FakeMcpProvider;
let vault: FakeMcpVault;
let flow: McpAddFlow;
let connections: McpConnections;
let granted: boolean;

beforeEach(() => {
  provider = new FakeMcpProvider();
  granted = true;
  const platform: McpPlatform = {
    fetch: provider.fetch, clientName: 'Synthetic client', identity: () => provider.identity(), clock: { now: () => Date.now(), sleep: async () => undefined },
    access: { contains: async () => granted, onAdded: () => () => undefined, remove: async () => undefined },
  };
  vault = new FakeMcpVault({
    handle: async (command, operation) => await handleMcpAdd(flow, vault.vaults, command, operation)
      ?? await handleMcpEdit({ vaults: vault.vaults, flow, data: vault.data, accessToken: () => vault.session.getAccessToken(), changed: () => undefined }, command, operation)
      ?? handleEntryEdit({ vaults: vault.vaults, data: vault.data, accessToken: () => vault.session.getAccessToken(), changed: () => undefined }, command, operation),
    clear: () => flow.discard(),
  });
  const run = (work: Parameters<typeof vault.service.run<void>>[0]) => vault.service.run(work);
  connections = new McpConnections({ platform, vaults: vault.vaults, data: vault.data, accessToken: () => vault.session.getAccessToken(), run, changed: () => undefined, recovery: { refused: async () => false, refuse: async () => undefined } });
  flow = new McpAddFlow({ platform, vaults: vault.vaults, data: vault.data, run, saved: () => undefined, connections, randomUUID: () => crypto.randomUUID() });
});

const reply = (command: WorkspaceCommand) => vault.service.handle(command);
async function send(command: WorkspaceCommand) { const answer = await reply(command); if (!answer?.ok) throw new Error(answer?.code); }
const settled = () => vi.waitFor(() => { const view = flow.view()!; if (view.busy || (view.step === 'detecting' && !view.error) || view.step === 'waiting') throw new Error('running'); return view; });
const step = async (action: 'sign-in' | 'tools' | 'use-key' | 'discard') => { await send({ type: 'workspace/mcp-add-step', flowId: flow.view()!.flowId, action }); return action === 'discard' ? null : settled(); };
const save = async (name = 'Analytics') => { await send({ type: 'workspace/mcp-add-save', flowId: flow.view()!.flowId, name, keyLabel: 'New key' }); return settled(); };

async function add(kind: 'oauth' | 'header', headers: Record<string, string> = {}): Promise<string> {
  if (kind === 'header') { provider.resource = null; provider.metadata = null; provider.apiKey = { name: 'authorization', value: `Bearer ${KEY}` }; }
  await send({ type: 'workspace/mcp-add-start', source: JSON.stringify({ mcpServers: { Analytics: { url: MCP_URL, headers } } }) });
  await settled();
  if (kind === 'oauth') await step('sign-in');
  else { await send({ type: 'workspace/mcp-add-test', flowId: flow.view()!.flowId, headerName: 'Authorization', value: KEY }); await settled(); }
  await step('tools');
  const { entryId } = (await save()).saved!;
  await step('discard');
  vault.requests.length = 0;
  provider.requests.length = 0;
  return entryId;
}
const edit = (entryId: string, extra: object = {}): Extract<WorkspaceCommand, { type: 'workspace/mcp-edit' }> =>
  ({ type: 'workspace/mcp-edit', vaultId: VAULT, entryId, revision: '1', name: 'Analytics', description: '', ...extra });
const connectTo = async (entryId: string, url: string, authKind: 'oauth' | 'header', extraHeaders?: 'keep' | 'remove') => {
  await send({ type: 'workspace/mcp-edit-connect', vaultId: VAULT, entryId, revision: '1', name: 'Renamed', description: 'About', url, authKind, ...(extraHeaders ? { extraHeaders } : {}) });
  return settled();
};
const keyOf = async (entryId: string) => { const { auth } = (await vault.read(entryId)).secret.content; if (auth.kind !== 'header') throw new Error(); return auth.keyEntryId; };

describe('editing a server in place', () => {
  it('changes the name, description and icon without touching the connection or the access', async () => {
    const entryId = await add('oauth');
    const grant = await vault.addGrant(entryId);
    const { tokens } = await vault.read(entryId);
    await send(edit(entryId, { name: ' Reports ', description: 'Quarterly', icon: 'dns' }));
    const after = await vault.read(entryId);
    expect(after.secret).toMatchObject({ memberLabel: 'Reports', agentLabel: 'Reports', description: 'Quarterly', icon: { kind: 'glyph', value: 'dns' } });
    expect(after.tokens).toEqual(tokens);
    expect(vault.servers.get(entryId)).toMatchObject({ connectionState: 'connected', stateRevision: '1' });
    expect((await vault.openPackage(grant)).payload.server).toMatchObject({ url: MCP_URL });
    expect(provider.requests).toEqual([]);
  });

  it('seals nothing when an Agent now has another key than the one given access, and leaves out an expired access', async () => {
    const entryId = await add('oauth');
    const kept = await vault.addGrant(entryId);
    const expired = await vault.addGrant(entryId, { expiresAt: '2020-01-01T00:00:00Z' });
    await send(edit(entryId, { name: 'Reports' }));
    expect(vault.sent('PUT', entryId)[0]!.body.update.mcpGrantPackages.map((item: { package: { grantId: string } }) => item.package.grantId)).toEqual([kept.grantId]);
    expect((await vault.openPackage(kept)).scope).toMatchObject({ kind: 'readOnly', recipient: { agentId: kept.agentId } });
    expect(expired.package).toBeNull();
    kept.agent = generateAgentKeyPair();
    await expect(reply(edit(entryId, { revision: '2', name: 'Other' }))).resolves.toEqual({ ok: false, code: 'recipient-changed', agentId: kept.agentId });
    expect(vault.sent('PUT', entryId)).toHaveLength(1);
  });

  it('seals no package from a members\' copy other than the one stored for that grant', async () => {
    const entryId = await add('oauth');
    const grant = await vault.addGrant(entryId);
    const other = await vault.addGrant(entryId);
    vault.grants.splice(vault.grants.indexOf(other), 1);
    const stored = grant.memberScope;
    const payload = Buffer.from(stored.encodedSuitePayload, 'base64url');
    payload[payload.length - 1]! ^= 1;
    const sealed = () => vault.service.run(operation => vault.vaults.open(VAULT, operation, async vault => {
      const current = await vault.readServer(entryId);
      await vault.sealUpdate(current, { ...current.secret, memberLabel: 'Reports' });
    }));
    for (const [copy, error] of [
      [other.memberScope, 'cryptographic envelope descriptor is invalid'],
      [{ ...stored, encodedSuitePayload: payload.toString('base64url') }, 'cryptographic authentication failed'],
    ] as const) {
      grant.memberScope = copy;
      await expect(sealed()).rejects.toThrow(error);
      await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false });
    }
    expect(vault.sent('PUT', entryId)).toEqual([]);
    // No plaintext copy can be handed to the core, so none can be edited on the way.
    expectTypeOf<Extract<Parameters<typeof sealMcpAccessPackage>[0]['basis'], { copy: unknown }>['copy']>().toEqualTypeOf<McpObjectEnvelope>();
  });

  it('seals no revision whose keys changed outside one state key rotation', async () => {
    const entryId = await add('oauth');
    const refused = (change: (content: McpMemberSecret['content']) => McpMemberSecret['content']) => vault.service.run(operation =>
      vault.vaults.open(VAULT, operation, async vault => {
        const current = await vault.readServer(entryId);
        const body = await vault.sealUpdate(current, { ...current.secret, content: change(current.secret.content) });
        await operation.request(`/api/vaults/${VAULT}/mcp-servers/${entryId}`, 'PUT', { update: body, resetConnection: false });
      }));
    const fresh = generateMcpKeys();
    for (const change of [
      (content: McpMemberSecret['content']) => ({ ...content, catalogKey: fresh.catalogKey }),
      (content: McpMemberSecret['content']) => ({ ...content, stateKey: { ...fresh.stateKey, version: content.stateKey.version + 2 }, policyKey: fresh.policyKey }),
    ]) await expect(refused(change)).rejects.toMatchObject({ code: 'invalid' });
    // The same path seals a revision with unchanged keys.
    await expect(refused(content => content)).resolves.toBeUndefined();
    expect(vault.sent('PUT', entryId)).toHaveLength(1);
  });

  it('refuses a revision the member did not see, and an access change without the permission', async () => {
    const entryId = await add('oauth');
    await vault.addGrant(entryId);
    await expect(reply(edit(entryId, { revision: '2' }))).resolves.toMatchObject({ ok: false, code: 'conflict' });
    vault.permissions = 8;
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false, code: 'forbidden' });
    expect(String(vault.entries.get(entryId)!.revision)).toBe('1');
  });

  it('keeps a server with an API key connected, also at a new address the member confirmed for the same key', async () => {
    const entryId = await add('header');
    const keyEntryId = await keyOf(entryId);
    const header = { url: NEW_URL, name: 'Authorization', keyEntryId };
    for (const confirmedHost of [undefined, 'mcp.example.com'])
      await expect(reply(edit(entryId, { header: { ...header, ...(confirmedHost ? { confirmedHost } : {}) } }))).resolves.toMatchObject({ ok: false, code: 'invalid' });
    expect(vault.sent('PUT', entryId)).toEqual([]);
    await send(edit(entryId, { header: { ...header, confirmedHost: 'new.example.com' } }));
    expect((await vault.read(entryId)).secret.content).toMatchObject({ server: { url: NEW_URL, host: 'new.example.com' }, auth: { keyEntryId, prefix: 'Bearer ' } });
    expect(vault.servers.get(entryId)!.connectionState).toBe('connected');
  });

  it('needs no confirmation for another key, and drops the scheme of another header', async () => {
    const entryId = await add('header');
    const keyEntryId = await vault.addEntry(newKeySecret('Other', 'other-value'));
    await send(edit(entryId, { header: { url: NEW_URL, name: 'X-Api-Key', keyEntryId } }));
    expect((await vault.read(entryId)).secret.content.auth).toEqual({ kind: 'header', headerName: 'X-Api-Key', prefix: '', keyEntryId });
    expect(vault.sent('PUT', entryId)[0]!.body).toMatchObject({ keyEntryId, resetConnection: true });
  });

  it('never moves a sign-in to another address without the connect step', async () => {
    const entryId = await add('oauth');
    await expect(reply(edit(entryId, { header: { url: NEW_URL, name: 'Authorization', keyEntryId: crypto.randomUUID() } }))).resolves.toMatchObject({ ok: false, code: 'invalid' });
  });

  it('takes the icon of the new host only when the old one was automatic', async () => {
    vault.icons.set('mcp.example.com', '99999999-9999-4999-8999-999999999991');
    vault.icons.set('new.example.com', '99999999-9999-4999-8999-999999999992');
    const automatic = await add('header');
    const header = async (entryId: string) => ({ url: NEW_URL, name: 'Authorization', keyEntryId: await keyOf(entryId), confirmedHost: 'new.example.com' });
    await send(edit(automatic, { header: await header(automatic) }));
    expect((await vault.read(automatic)).secret.icon).toMatchObject({ assetId: '99999999-9999-4999-8999-999999999992' });
    const chosen = await add('header');
    await send(edit(chosen, { icon: 'dns' }));
    await send(edit(chosen, { revision: '2', header: await header(chosen) }));
    expect((await vault.read(chosen)).secret.icon).toEqual({ kind: 'glyph', value: 'dns' });
  });
});

describe('editing through the connect step', () => {
  /** The same provider also serves the new address. */
  function move() {
    const original = provider.fetch;
    const moved = ((input: string, init?: RequestInit) => original(input.replace('new.example.com', 'mcp.example.com'), init)) as typeof fetch;
    Object.assign((flow as unknown as { deps: { platform: McpPlatform } }).deps.platform, { fetch: moved });
    provider.resource = { ...provider.resource, resource: NEW_URL };
  }

  it('signs in at the new address, drops the old tokens first and publishes the new tools', async () => {
    const entryId = await add('oauth', { 'X-Region': 'eu' });
    const grant = await vault.addGrant(entryId);
    const { access, refresh } = provider.signedIn()[0]!;
    move();
    provider.tools = [{ name: 'report-get', annotations: { readOnlyHint: true } }];
    await expect(connectTo(entryId, NEW_URL, 'oauth', 'keep')).resolves.toMatchObject({ step: 'signin', host: 'new.example.com', editing: { name: 'Renamed' }, extraHeaderNames: ['X-Region'] });
    await step('sign-in');
    await step('tools');
    expect(vault.requests.filter(request => request.method !== 'GET')).toEqual([]);
    await save('Renamed');
    expect(vault.requests.filter(request => request.method !== 'GET').map(request => request.path.split('/').at(-1))).toEqual(['refresh-lease', entryId, 'catalog', 'refresh-lease', 'reconnection']);
    const after = await vault.read(entryId);
    expect(after.secret).toMatchObject({ memberLabel: 'Renamed', description: 'About', content: { server: { url: NEW_URL }, auth: { issuer: ISSUER, resource: NEW_URL }, extraHeaders: [{ name: 'X-Region' }] } });
    expect(after.tokens).toMatchObject({ serverOrigin: 'https://new.example.com' });
    expect(after.catalog).toMatchObject({ tools: [{ name: 'report-get', change: { kind: 'added' } }], removedTools: [{ name: 'query-run' }] });
    expect(vault.servers.get(entryId)).toMatchObject({ connectionState: 'connected', stateRevision: '2' });
    expect((await vault.openPackage(grant)).payload.server).toEqual({ url: NEW_URL, host: 'new.example.com' });
    for (const token of [access, refresh!]) expect(provider.seenBy('mcp.example.com', token)).toBe(false);
    expect(provider.sent('/revoke').map(request => request.body)).toEqual([expect.stringContaining(refresh!)]);
    expect(connections.view({ vaultId: VAULT, entryId })).toBeNull();
  });

  it('switches between a key and a sign-in', async () => {
    const entryId = await add('oauth');
    provider.apiKey = { name: 'authorization', value: `Bearer ${KEY}` };
    await expect(connectTo(entryId, MCP_URL, 'header')).resolves.toMatchObject({ step: 'apikey' });
    await send({ type: 'workspace/mcp-add-test', flowId: flow.view()!.flowId, headerName: 'Authorization', value: KEY });
    await settled();
    await step('tools');
    await save();
    expect(vault.servers.get(entryId)).toMatchObject({ tokenState: null, connectionState: 'connected' });
    await expect(vault.open(await keyOf(entryId))).resolves.toMatchObject({ content: { value: KEY } });
  });

  it('keeps the server when the sign-in is refused, or somebody changed it meanwhile', async () => {
    const entryId = await add('oauth');
    const before = await vault.read(entryId);
    move();
    await connectTo(entryId, NEW_URL, 'oauth');
    provider.answer = () => null;
    await expect(step('sign-in')).resolves.toMatchObject({ step: 'signin' });
    expect(await vault.read(entryId)).toEqual(before);
    provider.answer = url => url;
    await step('sign-in');
    await step('tools');
    await send(edit(entryId, { name: 'Faster' }));
    await expect(save()).resolves.toMatchObject({ step: 'tools', error: 'changed-meanwhile', saved: null });
    expect((await vault.read(entryId)).secret).toMatchObject({ memberLabel: 'Faster', content: { server: { url: MCP_URL } } });
    await step('discard');
    await vi.waitFor(() => expect(provider.sent('/revoke')).toHaveLength(1));
  });

  it('leaves a server that asks for a new sign-in when the tokens cannot be stored', async () => {
    const entryId = await add('oauth');
    move();
    await connectTo(entryId, NEW_URL, 'oauth');
    await step('sign-in');
    await step('tools');
    vault.before('PUT', '/reconnection', () => Response.json({ code: 'mcp-lease-lost' }, { status: 409 }));
    await expect(save()).resolves.toMatchObject({ saved: { entryId } });
    expect(vault.servers.get(entryId)).toMatchObject({ connectionState: 'reconnectRequired', tokenState: null });
  });
});

describe('an address with a query', () => {
  it('keeps it while the member leaves the address alone, and never lets it be lost silently', async () => {
    const entryId = await add('header');
    const keyEntryId = await keyOf(entryId);
    await send(edit(entryId, { header: { url: `${MCP_URL}?tenant=secret-tenant`, name: 'Authorization', keyEntryId } }));
    await send(edit(entryId, { revision: '2', header: { url: `${MCP_URL}?tenant=…`, name: 'X-Api-Key', keyEntryId } }));
    expect((await vault.read(entryId)).secret.content.server.url).toBe(`${MCP_URL}?tenant=secret-tenant`);
    await expect(reply(edit(entryId, { revision: '3', header: { url: 'https://mcp.example.com/other?tenant=…', name: 'X-Api-Key', keyEntryId } }))).resolves.toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('an answer with another revision than this device knows', () => {
  async function replayed() {
    const entryId = await add('header');
    const keyEntryId = await keyOf(entryId);
    const old = vault.detail(entryId);
    await vault.addGrant(entryId);
    await send(edit(entryId, { header: { url: NEW_URL, name: 'Authorization', keyEntryId, confirmedHost: 'new.example.com' } }));
    vault.replayed.set(entryId, old);
    vault.requests.length = 0;
    return { entryId, keyEntryId };
  }

  it('is refused before anything is sealed', async () => {
    const { entryId } = await replayed();
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false, code: 'older-data' });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('is refused also when the local copy goes back', async () => {
    const { entryId } = await replayed();
    vault.localRevisions.set(entryId, '1');
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false, code: 'older-data' });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('is refused for the key as well', async () => {
    const entryId = await add('header');
    const keyEntryId = await keyOf(entryId);
    await vault.addGrant(entryId);
    vault.localRevisions.set(keyEntryId, '2');
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false, code: 'conflict' });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('is refused as older data when this device saw a newer revision', async () => {
    const entryId = await add('oauth');
    await vault.data.noteEntryRevision(VAULT, entryId, '3');
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false, code: 'older-data' });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('brings a local copy that is behind up to date for an action of the member', async () => {
    const entryId = await add('oauth');
    vault.localRevisions.set(entryId, '0');
    vault.data.refreshAfterWrite = async () => { vault.localRevisions.clear(); return []; };
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: true });
  });
});

describe('the sign-in an edit replaces', () => {
  const target = (entryId: string) => ({ vaultId: VAULT, entryId });
  const REMAINS = { phase: 'connected', previousSessionMayRemain: true };
  /** Switches a signed-in server to an API key, up to the last click. */
  async function toKey() {
    const entryId = await add('oauth');
    const [session] = provider.signedIn();
    provider.apiKey = { name: 'authorization', value: `Bearer ${KEY}` };
    await expect(connectTo(entryId, MCP_URL, 'header')).resolves.toMatchObject({ previousSignInOrigins: [ISSUER] });
    await send({ type: 'workspace/mcp-add-test', flowId: flow.view()!.flowId, headerName: 'Authorization', value: KEY });
    await settled();
    await step('tools');
    return { entryId, refresh: session!.refresh! };
  }

  it('finishes an edit whose answer was lost instead of refusing it as a conflict', async () => {
    const { entryId, refresh } = await toKey();
    vault.failAfter('PUT', entryId);
    await expect(save()).resolves.toMatchObject({ error: expect.any(String), saved: null });
    await expect(save()).resolves.toMatchObject({ saved: { entryId } });
    expect(vault.sent('PUT', entryId)).toHaveLength(1);
    expect((await vault.read(entryId)).secret.content.auth).toMatchObject({ kind: 'header', headerName: 'Authorization' });
    expect(provider.sent('/revoke').some(({ body }) => body.includes(refresh))).toBe(true);
  });

  it('starts again from the shown revision when the lost edit was not stored', async () => {
    const { entryId } = await toKey();
    vault.before('PUT', entryId, () => { throw new TypeError('Failed to fetch'); });
    await save();
    // The lease of the first try ends on its own; it is not what this checks.
    vault.servers.get(entryId)!.lease = null;
    await expect(save()).resolves.toMatchObject({ saved: { entryId } });
    expect(vault.sent('PUT', entryId)).toHaveLength(2);
  });

  it('adds no notice after a lock that came while the old sign-in was being ended', async () => {
    const { entryId } = await toKey();
    provider.once('POST /revoke', () => { connections.clear(); return new Response(null, { status: 503 }); });
    await save();
    expect(provider.sent('/revoke')).toHaveLength(1);
    expect(connections.view(target(entryId))).toBeNull();
  });

  it('ends after the edit is stored, at its own issuer', async () => {
    const { entryId, refresh } = await toKey();
    vault.before('PUT', entryId, () => { expect(provider.sent('/revoke')).toEqual([]); return undefined; });
    await save();
    expect(provider.sent('/revoke').map(({ host, body }) => [host, body.includes(refresh)])).toEqual([['auth.example.com', true]]);
    expect(provider.signedIn()).toEqual([]);
    expect(connections.view(target(entryId))).toBeNull();
  });

  it('goes on when the edit is refused', async () => {
    const { entryId } = await toKey();
    vault.before('PUT', entryId, () => Response.json({ code: 'stale-revision' }, { status: 409 }));
    await expect(save()).resolves.toMatchObject({ error: 'changed-meanwhile' });
    expect(provider.sent('/revoke')).toEqual([]);
    expect(provider.signedIn()).toHaveLength(1);
  });

  it.each([
    ['the provider refuses', () => provider.once('POST /revoke', new Response(null, { status: 503 }))],
    ['the provider has no address for it', () => { delete provider.metadata!.revocation_endpoint; }],
    ['the extension has no access to the provider', () => { granted = false; }],
    ['another client keeps the lease', (entryId: string) => { vault.servers.get(entryId)!.lease = { token: 'A'.repeat(43), until: Date.now() + 10 * 60_000 }; }],
  ])('leaves a notice but stays edited when %s', async (_name, change) => {
    const { entryId } = await toKey();
    change(entryId);
    const now = vi.spyOn(Date, 'now');
    // Waiting for the lease takes no real time here.
    let passed = Date.now();
    now.mockImplementation(() => passed += 1_000);
    await expect(save()).resolves.toMatchObject({ saved: { entryId } });
    now.mockRestore();
    expect((await vault.read(entryId)).secret.content.auth.kind).toBe('header');
    expect(connections.view(target(entryId))).toEqual(REMAINS);
  });
});

describe('extra headers of a server that moves', () => {
  const REGION = { 'X-Region': 'secret-region' };
  const keyed = async () => {
    const entryId = await add('header', REGION);
    return { entryId, header: { url: NEW_URL, name: 'Authorization', keyEntryId: await keyOf(entryId), confirmedHost: 'new.example.com' } };
  };

  it('need an answer before anything is saved, also with another key', async () => {
    const { entryId, header } = await keyed();
    await expect(reply(edit(entryId, { header }))).resolves.toMatchObject({ ok: false, code: 'invalid' });
    const other = await vault.addEntry(newKeySecret('Other', 'other-value'));
    await expect(reply(edit(entryId, { header: { ...header, keyEntryId: other, confirmedHost: undefined } }))).resolves.toMatchObject({ ok: false, code: 'invalid' });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it.each([['keep', [{ name: 'X-Region', value: 'secret-region' }]], ['remove', []]] as const)('follow the answer "%s"', async (extraHeaders, expected) => {
    const { entryId, header } = await keyed();
    await send(edit(entryId, { header, extraHeaders }));
    expect((await vault.read(entryId)).secret.content).toMatchObject({ server: { url: NEW_URL }, extraHeaders: expected });
  });

  it('stay without a question on the same origin', async () => {
    const { entryId, header } = await keyed();
    await send(edit(entryId, { header: { ...header, url: 'https://mcp.example.com/other' } }));
    expect((await vault.read(entryId)).secret.content.extraHeaders).toEqual([{ name: 'X-Region', value: 'secret-region' }]);
  });

  it.each([['oauth', 'oauth'], ['oauth', 'header'], ['header', 'oauth']] as const)('need an answer before the new host is contacted (%s to %s)', async (from, to) => {
    const entryId = await add(from, REGION);
    await expect(reply({ type: 'workspace/mcp-edit-connect', vaultId: VAULT, entryId, revision: '1', name: 'Analytics', description: '', url: NEW_URL, authKind: to }))
      .resolves.toMatchObject({ ok: false, code: 'invalid' });
    expect(flow.view()).toBeNull();
    expect(provider.requests).toEqual([]);
    await expect(connectTo(entryId, NEW_URL, to, 'remove')).resolves.toMatchObject({ extraHeaderNames: [] });
    await step('discard');
    await expect(connectTo(entryId, NEW_URL, to, 'keep')).resolves.toMatchObject({ extraHeaderNames: ['X-Region'] });
    expect(provider.requests.some(request => [...request.headers.values()].includes('secret-region'))).toBe(false);
  });
});

it('keeps the stored query exactly when a switch of the sign-in leaves the address alone', async () => {
  const entryId = await add('header');
  const keyEntryId = await keyOf(entryId);
  const stored = `${MCP_URL}?tenant=a%20b&empty=&flag`;
  await send(edit(entryId, { header: { url: stored, name: 'Authorization', keyEntryId } }));
  await send(edit(entryId, { revision: '2', name: 'Reports' }));
  expect((await vault.read(entryId)).secret.content.server.url).toBe(stored);
  await send({ type: 'workspace/mcp-edit-connect', vaultId: VAULT, entryId, revision: '3', name: 'Reports', description: '', url: `${MCP_URL}?tenant=…&empty=…&…`, authKind: 'header' });
  await settled();
  provider.resource = { resource: 'unused' };
  const original = provider.fetch;
  Object.assign((flow as unknown as { deps: { platform: McpPlatform } }).deps.platform, { fetch: ((url: string, init?: RequestInit) => original(url.split('?')[0]!, init)) as typeof fetch });
  await send({ type: 'workspace/mcp-add-test', flowId: flow.view()!.flowId, headerName: 'Authorization', keyEntryId });
  await settled();
  await step('tools');
  await save('Reports');
  expect((await vault.read(entryId)).secret.content.server.url).toBe(stored);
});

describe('changing the tool scope of an access', () => {
  const scopeOf = (entryId: string, grantId: string) => reply({ type: 'workspace/mcp-grant-scope-view', vaultId: VAULT, entryId, grantId });
  const change = (entryId: string, grantId: string, scope: Extract<WorkspaceCommand, { type: 'workspace/mcp-grant-scope' }>['scope']) =>
    reply({ type: 'workspace/mcp-grant-scope', vaultId: VAULT, entryId, grantId, scope });

  it('seals the new scope for the same Agent from the stored copy, without a new server revision', async () => {
    const entryId = await add('oauth');
    const grant = await vault.addGrant(entryId);
    await expect(scopeOf(entryId, grant.grantId)).resolves.toEqual({ ok: true, data: { scope: { kind: 'readOnly' } } });
    await expect(change(entryId, grant.grantId, { kind: 'selected', tools: ['b-tool', 'a-tool', 'b-tool'] })).resolves.toEqual({ ok: true, data: null });
    expect(vault.sent('PUT', `/grants/${grant.grantId}/scope`)[0]!.body).toMatchObject({ expectedPackageRevision: '1' });
    expect(grant.packageRevision).toBe(2n);
    const { scope, payload } = await vault.openPackage(grant);
    expect(scope).toMatchObject({ kind: 'selected', tools: ['a-tool', 'b-tool'], recipient: { agentId: grant.agentId }, stateKeyVersion: 1 });
    expect(payload).toBeDefined();
    await expect(scopeOf(entryId, grant.grantId)).resolves.toEqual({ ok: true, data: { scope: { kind: 'selected', tools: ['a-tool', 'b-tool'] } } });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('opens and seals the copy under the version of the member\'s own Vault key envelope, not one the answer names', async () => {
    const entryId = await add('oauth');
    const grant = await vault.addGrant(entryId);
    vault.vaultRow.currentKeyEpoch = { ...vault.vaultRow.currentKeyEpoch, vaultKeyVersion: 2 };
    await expect(scopeOf(entryId, grant.grantId)).resolves.toEqual({ ok: true, data: { scope: { kind: 'readOnly' } } });
    await expect(change(entryId, grant.grantId, { kind: 'all' })).resolves.toEqual({ ok: true, data: null });
    expect((await vault.openPackage(grant)).scope).toMatchObject({ kind: 'all' });
  });

  it('needs both VaultManage and GrantManage, and changes nothing that moved meanwhile', async () => {
    const entryId = await add('oauth');
    const grant = await vault.addGrant(entryId);
    vault.permissions = 8;
    await expect(change(entryId, grant.grantId, { kind: 'all' })).resolves.toMatchObject({ ok: false, code: 'forbidden' });
    vault.permissions = 8 | 32;
    const scopeBefore = grant.memberScope;
    vault.before('PUT', `/grants/${grant.grantId}/scope`, () => { grant.packageRevision += 1n; return undefined; });
    await expect(change(entryId, grant.grantId, { kind: 'all' })).resolves.toMatchObject({ ok: false, code: 'conflict' });
    expect(grant.memberScope).toBe(scopeBefore);
    await expect(change(entryId, crypto.randomUUID(), { kind: 'all' })).resolves.toMatchObject({ ok: false, code: 'conflict' });
  });

  it('gives nothing to an Agent whose key changed', async () => {
    const entryId = await add('oauth');
    const grant = await vault.addGrant(entryId);
    grant.agent = generateAgentKeyPair();
    await expect(change(entryId, grant.grantId, { kind: 'all' })).resolves.toEqual({ ok: false, code: 'recipient-changed', agentId: grant.agentId });
    expect(vault.sent('PUT', `/grants/${grant.grantId}/scope`)).toEqual([]);
  });
});

describe('editing the Key of a server', () => {
  const scope = (entryId: string) => ({ vaultId: VAULT, entryId });
  const saveKey = (entryId: string, value: string, revision = '1') =>
    reply({ type: 'workspace/entry-edit-save', ...scope(entryId), revision, entry: { entryType: 'key', label: 'New key', value } });

  it('gives every Agent of the server a package with the new value and the same tools', async () => {
    const serverId = await add('header');
    const keyId = await keyOf(serverId);
    const [first, second] = [await vault.addGrant(serverId), await vault.addGrant(serverId)];
    await expect(saveKey(keyId, 'rotated-value')).resolves.toEqual({ ok: true, data: null });
    for (const grant of [first, second]) {
      const { scope: tools, payload } = await vault.openPackage(grant);
      expect(tools).toMatchObject({ kind: 'readOnly', recipient: { agentId: grant.agentId } });
      expect(JSON.stringify(payload)).toContain('rotated-value');
      expect(JSON.stringify(payload)).not.toContain(KEY);
    }
  });

  it('gives a revoked access nothing, even when the server still lists it, and reports a changed Agent key', async () => {
    const serverId = await add('header');
    const keyId = await keyOf(serverId);
    const [kept, ended] = [await vault.addGrant(serverId), await vault.addGrant(serverId)];
    await send({ type: 'workspace/revoke-grant', vaultId: VAULT, grantId: ended.grantId, mcpEntryId: serverId });
    vault.listsRevoked = true;
    await expect(saveKey(keyId, 'rotated-value')).resolves.toMatchObject({ ok: true });
    expect(ended.package).toBeNull();
    kept.agent = generateAgentKeyPair();
    await expect(saveKey(keyId, 'third-value', '2')).resolves.toEqual({ ok: false, code: 'recipient-changed', agentId: kept.agentId });
    expect(vault.sent('PUT', keyId)).toHaveLength(1);
  });
});
