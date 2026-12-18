import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMcpProvider, ISSUER, MCP_URL } from '../../test/fake-mcp-provider';
import { FakeMcpVault } from '../../test/fake-mcp-vault';
import { VAULT } from '../../test/fake-vault-keys';
import type { WorkspaceCommand } from '../../shared/workspace/commands';
import { handleMcpAdd } from './add-actions';
import { McpAddFlow } from './add-flow';
import { McpConnections } from './connections';
import { handleMcpEdit } from './edit-actions';
import type { McpPlatform } from './platform';
import { newKeySecret } from './vault';

vi.mock('../../shared/crypto/member-key', async () => (await import('../../test/fake-vault-keys')).memberKeyModule);
vi.mock('../vault/protocol2/vault-keys', async () => (await import('../../test/fake-vault-keys')).vaultKeysModule);

const KEY = 'synthetic-key-value';
const NEW_URL = 'https://new.example.com/mcp';
let provider: FakeMcpProvider;
let vault: FakeMcpVault;
let flow: McpAddFlow;

beforeEach(() => {
  provider = new FakeMcpProvider();
  const platform: McpPlatform = {
    fetch: provider.fetch, clientName: 'Synthetic client', identity: () => provider.identity(), clock: { now: () => Date.now(), sleep: async () => undefined },
    access: { contains: async () => true, onAdded: () => () => undefined, remove: async () => undefined },
  };
  vault = new FakeMcpVault({
    handle: async (command, operation) => await handleMcpAdd(flow, vault.vaults, command, operation)
      ?? handleMcpEdit({ vaults: vault.vaults, flow, data: vault.data, changed: () => undefined }, command, operation),
    clear: () => flow.clear(),
  });
  const run = (work: Parameters<typeof vault.service.run<void>>[0]) => vault.service.run(work);
  const connections = new McpConnections({ platform, vaults: vault.vaults, data: vault.data, accessToken: () => vault.session.getAccessToken(), run, changed: () => undefined });
  flow = new McpAddFlow({ platform, vaults: vault.vaults, data: vault.data, run, saved: () => undefined, connect: (...args) => connections.connect(...args), randomUUID: () => crypto.randomUUID() });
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
const connectTo = async (entryId: string, url: string, authKind: 'oauth' | 'header') => {
  await send({ type: 'workspace/mcp-edit-connect', vaultId: VAULT, entryId, revision: '1', name: 'Renamed', description: 'About', url, authKind });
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
    await expect(connectTo(entryId, NEW_URL, 'oauth')).resolves.toMatchObject({ step: 'signin', host: 'new.example.com', editing: { name: 'Renamed' }, extraHeaderNames: ['X-Region'] });
    await step('sign-in');
    await step('tools');
    expect(vault.requests.filter(request => request.method !== 'GET')).toEqual([]);
    await save('Renamed');
    expect(vault.requests.filter(request => request.method !== 'GET').map(request => request.path.split('/').at(-1))).toEqual([entryId, 'catalog', 'refresh-lease', 'reconnection']);
    const after = await vault.read(entryId);
    expect(after.secret).toMatchObject({ memberLabel: 'Renamed', description: 'About', content: { server: { url: NEW_URL }, auth: { issuer: ISSUER, resource: NEW_URL }, extraHeaders: [{ name: 'X-Region' }] } });
    expect(after.tokens).toMatchObject({ serverOrigin: 'https://new.example.com' });
    expect(after.catalog).toMatchObject({ tools: [{ name: 'report-get', change: { kind: 'added' } }], removedTools: [{ name: 'query-run' }] });
    expect(vault.servers.get(entryId)).toMatchObject({ connectionState: 'connected', stateRevision: '2' });
    expect((await vault.openPackage(grant)).payload.server).toEqual({ url: NEW_URL, host: 'new.example.com' });
    for (const token of [access, refresh!]) expect(provider.seenBy('mcp.example.com', token) || provider.seenBy('auth.example.com', token)).toBe(false);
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

describe('an answer with another revision than the local copy', () => {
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
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false, code: 'conflict' });
    expect(vault.sent('PUT', entryId)).toEqual([]);
  });

  it('is refused also when the local copy goes back', async () => {
    const { entryId } = await replayed();
    vault.localRevisions.set(entryId, '1');
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: false, code: 'conflict' });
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

  it('brings a local copy that is behind up to date for an action of the member', async () => {
    const entryId = await add('oauth');
    vault.localRevisions.set(entryId, '0');
    vault.data.refreshAfterWrite = async () => { vault.localRevisions.clear(); return []; };
    await expect(reply(edit(entryId, { name: 'Reports' }))).resolves.toMatchObject({ ok: true });
  });
});
