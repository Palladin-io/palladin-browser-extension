import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeMcpProvider, ISSUER, MCP_URL } from '../../test/fake-mcp-provider';
import { FakeMcpVault } from '../../test/fake-mcp-vault';
import { VAULT } from '../../test/fake-vault-keys';
import type { WorkspaceCommand } from '../../shared/workspace/commands';
import type { McpAddView } from '../../shared/workspace/mcp-add';
import { handleMcpAdd } from './add-actions';
import { McpAddFlow } from './add-flow';
import type { McpPlatform } from './platform';
import { newKeySecret } from './vault';

vi.mock('../../shared/crypto/member-key', async () => (await import('../../test/fake-vault-keys')).memberKeyModule);
vi.mock('../vault/protocol2/vault-keys', async () => (await import('../../test/fake-vault-keys')).vaultKeysModule);

const MCP = 'https://mcp.example.com';
const KEY = 'synthetic-key-value';
let provider: FakeMcpProvider;
let vault: FakeMcpVault;
let flow: McpAddFlow;
let granted: Set<string>;
let removed: string[];
let listeners: Set<() => void>;
let platform: McpPlatform;
const saved = vi.fn();

beforeEach(() => {
  provider = new FakeMcpProvider();
  granted = new Set([MCP, ISSUER]);
  removed = [];
  listeners = new Set();
  saved.mockClear();
  platform = {
    fetch: provider.fetch, clientName: 'Synthetic client', identity: () => provider.identity(), clock: { now: () => Date.now(), sleep: async () => undefined },
    access: {
      contains: async origins => origins.every(origin => granted.has(origin)),
      onAdded: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      remove: async origins => { for (const origin of origins) { granted.delete(origin); removed.push(origin); } },
    },
  };
  vault = new FakeMcpVault({ handle: (command, operation) => handleMcpAdd(flow, vault.vaults, command, operation), clear: () => flow.discard() });
  flow = new McpAddFlow({ platform, vaults: vault.vaults, data: vault.data, run: work => vault.service.run(work), saved, connections: {} as never, randomUUID: () => crypto.randomUUID() });
});
afterEach(() => { vi.useRealTimers(); });

const allow = (origin: string) => { granted.add(origin); for (const listener of listeners) listener(); };
async function send(command: WorkspaceCommand): Promise<McpAddView | null> {
  const reply = await vault.service.handle(command);
  if (!reply?.ok) throw new Error(reply?.code);
  return reply.data as McpAddView | null;
}
const view = () => flow.view()!;
const settled = () => vi.waitFor(() => { const shown = flow.view(); if (!shown || shown.busy || (shown.step === 'detecting' && !shown.error) || shown.step === 'waiting') throw new Error('running'); return shown; });
async function start(source = MCP_URL) { await send({ type: 'workspace/mcp-add-start', source }); return settled(); }
async function step(action: Extract<WorkspaceCommand, { type: 'workspace/mcp-add-step' }>['action']) {
  await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action });
  return settled();
}
const test = async (input: { headerName: string; value?: string; keyEntryId?: string }) => { await send({ type: 'workspace/mcp-add-test', flowId: view().flowId, ...input }); return settled(); };
const save = async (extra: object = {}) => { await send({ type: 'workspace/mcp-add-save', flowId: view().flowId, name: ' Analytics ', keyLabel: 'Analytics API key', ...extra }); return settled(); };
const configuration = (headers: Record<string, string>) => JSON.stringify({ mcpServers: { analytics: { url: MCP_URL, headers } } });

describe('adding a server with a sign-in', () => {
  it('detects it, signs in, lists the tools and stores everything in one request', async () => {
    await expect(start()).resolves.toMatchObject({ step: 'signin', host: 'mcp.example.com', name: 'Example', vaultId: VAULT,
      signIn: { authorizationServer: 'auth.example.com', scopes: ['mcp', 'offline_access', 'openid'], origins: [ISSUER], available: true } });
    await expect(step('sign-in')).resolves.toMatchObject({ step: 'connected', connection: { account: 'synthetic@example.invalid', automaticRefresh: true } });
    expect(vault.servers.size).toBe(0);
    await expect(step('tools')).resolves.toMatchObject({ step: 'tools', tools: [{ name: 'query-run', access: 'read' }] });
    const { saved: target } = await save();
    expect(target).toEqual({ vaultId: VAULT, entryId: [...vault.servers.keys()][0] });
    expect(saved).toHaveBeenCalledOnce();
    expect(vault.sent('POST', '/mcp-servers')).toHaveLength(1);
    const { secret, policy, catalog, tokens } = await vault.read(target!.entryId);
    expect(secret).toMatchObject({ memberLabel: 'Analytics', agentLabel: 'Analytics', discoverable: true, content: {
      server: { url: MCP_URL, host: 'mcp.example.com' }, auth: { kind: 'oauth', issuer: ISSUER, resource: MCP_URL, subject: 'synthetic-user-1', accountLabel: 'synthetic@example.invalid' } } });
    expect(policy).toMatchObject({ autoApproveToolChanges: true, agentsCanReconnect: true, classifications: [] });
    expect(catalog.tools).toMatchObject([{ name: 'query-run', change: null }]);
    expect(tokens).toMatchObject({ accessToken: provider.signedIn()[0]!.access, subject: 'synthetic-user-1' });
  });

  it('never shows a token or a header value to the popup, nor sends them in the clear', async () => {
    await start(configuration({ 'X-Region': 'secret-region' }));
    await step('sign-in');
    await step('tools');
    const shown = JSON.stringify(view());
    const { access, refresh } = provider.signedIn()[0]!;
    await save();
    const sent = JSON.stringify(vault.requests);
    for (const value of [access, refresh!, 'secret-region']) for (const text of [shown, sent]) expect(text).not.toContain(value);
    expect(sent).not.toContain(MCP_URL);
    expect(shown).toContain('X-Region');
  });

  it('sends the token and the extra headers to the server alone, and only after the sign-in', async () => {
    await start(configuration({ 'X-Region': 'secret-region' }));
    expect(provider.requests.some(request => request.headers.has('x-region'))).toBe(false);
    await step('sign-in');
    await step('tools');
    const { access } = provider.signedIn()[0]!;
    expect(provider.seenBy('mcp.example.com', access) && provider.seenBy('mcp.example.com', 'secret-region')).toBe(true);
    expect(provider.seenBy('auth.example.com', access) || provider.seenBy('auth.example.com', 'secret-region')).toBe(false);
  });

  it('waits for the access the member allows and gives it back when nothing is added', async () => {
    granted.clear();
    await send({ type: 'workspace/mcp-add-start', source: MCP_URL });
    expect(provider.requests).toEqual([]);
    allow(MCP);
    await expect(settled()).resolves.toMatchObject({ step: 'signin' });
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'sign-in' });
    expect(provider.launched).toEqual([]);
    allow(ISSUER);
    await expect(settled()).resolves.toMatchObject({ step: 'connected' });
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'discard' });
    await vi.waitFor(() => expect(removed.sort()).toEqual([ISSUER, MCP]));
    expect(provider.signedIn()).toEqual([]);
  });

  it('asks for access to a token endpoint elsewhere before it opens the sign-in', async () => {
    provider.metadata = { ...provider.metadata, token_endpoint: 'https://token.example.com/token' };
    const blocked = () => { throw new TypeError('Failed to fetch'); };
    for (const document of ['oauth-authorization-server', 'openid-configuration']) provider.once(`GET /.well-known/${document}`, blocked);
    await expect(start()).resolves.toMatchObject({ step: 'signin', signIn: { origins: [ISSUER] } });
    await expect(step('sign-in')).resolves.toMatchObject({ step: 'signin', error: 'access-needed', signIn: { origins: [ISSUER, 'https://token.example.com'] } });
    expect(provider.launched).toEqual([]);
  });

  it('returns to the sign-in after a closed window, and keeps nothing after a refusal', async () => {
    await start();
    provider.answer = () => null;
    await expect(step('sign-in')).resolves.toMatchObject({ step: 'signin', error: null, connection: null });
    provider.answer = url => { url.searchParams.delete('code'); url.searchParams.set('error', 'access_denied'); return url; };
    await expect(step('sign-in')).resolves.toMatchObject({ step: 'denied', connection: null });
    provider.answer = url => url;
    await expect(step('sign-in')).resolves.toMatchObject({ step: 'connected' });
    expect(vault.sent('POST', '/mcp-servers')).toEqual([]);
  });

  it.each([
    ['another state', (url: URL) => { url.searchParams.set('state', 'other'); return url; }, 'connect-failed'],
    ['another issuer', (url: URL) => { url.searchParams.set('iss', 'https://evil.example.com'); return url; }, 'sign-in-unsupported'],
    ['no issuer', (url: URL) => { url.searchParams.delete('iss'); return url; }, 'sign-in-unsupported'],
  ])('sends no code after an answer with %s', async (_name, answer, error) => {
    await start();
    provider.answer = answer;
    await expect(step('sign-in')).resolves.toMatchObject({ step: 'signin', error, connection: null });
    expect(provider.sent('/token')).toEqual([]);
  });

  it('ignores a window the member gave up and revokes what it still brings', async () => {
    await start();
    let finish!: () => void;
    provider.answer = async url => { await new Promise<void>(resolve => { finish = resolve; }); return url; };
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'sign-in' });
    await vi.waitFor(() => expect(provider.launched).toHaveLength(1));
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'cancel-sign-in' });
    finish();
    await Promise.resolve();
    expect(view()).toMatchObject({ step: 'signin', connection: null, error: null });
    provider.answer = url => url;
    let issue!: () => void;
    provider.once('POST /token', async () => { await new Promise<void>(resolve => { issue = resolve; }); provider.startSession('registered', 'late-access', 'late-refresh');
      return Response.json({ access_token: 'late-access', refresh_token: 'late-refresh', token_type: 'Bearer' }); });
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'sign-in' });
    await vi.waitFor(() => expect(provider.sent('/token')).toHaveLength(1));
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'cancel-sign-in' });
    issue();
    await vi.waitFor(() => expect(provider.sent('/revoke')[0]?.body).toContain('late-refresh'));
    expect(view().connection).toBeNull();
  });

  it('gives back access that was granted while the start was still looking up its Vault', async () => {
    granted.clear();
    const lookup = vault.data.sharedCopyVaults.bind(vault.data);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let waiting = false;
    vault.data.sharedCopyVaults = async () => { waiting = true; await gate; return lookup(); };
    const started = send({ type: 'workspace/mcp-add-start', source: MCP_URL });
    await vi.waitFor(() => expect(waiting).toBe(true));
    allow(MCP);
    release();
    await started;
    await settled();
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'discard' });
    await vi.waitFor(() => expect(removed).toEqual([MCP]));
  });

  it('gives back the access of a start that finds no Vault', async () => {
    granted.clear();
    vault.data.sharedCopyVaults = async () => { allow(MCP); return []; };
    await expect(vault.service.handle({ type: 'workspace/mcp-add-start', source: MCP_URL })).resolves.toMatchObject({ ok: false, code: 'invalid' });
    expect(removed).toEqual([MCP]);
    expect(flow.view()).toBeNull();
  });

  it('creates no flow from a start or an offer that was still looking up its Vault when the lock came', async () => {
    const lookup = vault.data.sharedCopyVaults.bind(vault.data);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let waiting = 0;
    vault.data.sharedCopyVaults = async () => { waiting += 1; await gate; return lookup(); };
    const started = vault.service.handle({ type: 'workspace/mcp-add-start', source: JSON.stringify({ mcpServers: { Analytics: { url: MCP_URL, headers: { authorization: 'Bearer synthetic-key' } } } }) });
    const offered = flow.offer({ url: MCP_URL, name: 'Analytics' });
    await vi.waitFor(() => expect(waiting).toBe(2));
    vault.lock();
    release();
    await started;
    await expect(offered).resolves.toBe(false);
    expect(flow.view()).toBeNull();
  });

  it('forgets the draft and revokes the tokens on lock, and lets no late result back in', async () => {
    granted.clear();
    await send({ type: 'workspace/mcp-add-start', source: MCP_URL });
    allow(MCP);
    await settled();
    granted.add(ISSUER);
    await step('sign-in');
    const [session] = provider.signedIn();
    let answer!: () => void;
    provider.once('POST /mcp', async () => { await new Promise<void>(resolve => { answer = resolve; }); return new Response(null, { status: 500 }); });
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'tools' });
    await vi.waitFor(() => expect(answer).toBeDefined());
    vault.lock();
    answer();
    await vi.waitFor(() => expect(provider.sent('/revoke')[0]?.body).toContain(session!.refresh));
    await vi.waitFor(() => expect(removed).toEqual([MCP]));
    expect(flow.view()).toBeNull();
    await expect(vault.service.handle({ type: 'workspace/mcp-add-state' })).resolves.toMatchObject({ ok: false, code: 'locked' });
  });

  it('offers no sign-in window in a browser without one, and none of a provider that breaks a rule', async () => {
    platform.identity = () => null;
    await expect(start()).resolves.toMatchObject({ step: 'signin', signIn: { available: false } });
    provider.metadata = { ...provider.metadata, code_challenge_methods_supported: ['plain'] };
    await expect(start()).resolves.toMatchObject({ step: 'apikey', signIn: null, error: 'sign-in-unsupported' });
    provider.resource = { ...provider.resource, resource: 'https://other.example.com/mcp' };
    await expect(start()).resolves.toMatchObject({ step: 'apikey', signIn: null, error: 'sign-in-unsupported' });
  });

  it('uses the metadata document of the backend only when the provider names itself in its answer', async () => {
    vault.clientMetadataUrl = 'https://panel.example.invalid/oauth/mcp/client.json';
    await start();
    await step('sign-in');
    expect(provider.launched[0]!.url.searchParams.get('client_id')).toBe(vault.clientMetadataUrl);
    provider.metadata = { ...provider.metadata, authorization_response_iss_parameter_supported: false };
    await start();
    await step('sign-in');
    expect(provider.launched[1]!.url.searchParams.get('client_id')).toMatch(/^registered-/);
  });
});

describe('adding a server with an API key', () => {
  beforeEach(() => { provider.resource = null; provider.metadata = null; provider.apiKey = { name: 'authorization', value: `Bearer ${KEY}` }; });

  it('saves a new key and the server together, after a test', async () => {
    await expect(start()).resolves.toMatchObject({ step: 'apikey', headerName: 'Authorization', hasKey: false, error: null });
    await expect(test({ headerName: 'Authorization', value: 'wrong' })).resolves.toMatchObject({ step: 'apikey-failed' });
    expect(vault.entries.size).toBe(0);
    await expect(test({ headerName: 'Authorization', value: KEY })).resolves.toMatchObject({ step: 'apikey-ok', hasKey: true });
    expect(JSON.stringify(view())).not.toContain(KEY);
    await step('tools');
    const { saved: target } = await save();
    const body = vault.sent('POST', '/mcp-servers')[0]!.body;
    expect(body).not.toHaveProperty('tokenState');
    const { secret } = await vault.read(target!.entryId);
    const { auth } = secret.content;
    expect(auth).toEqual({ kind: 'header', headerName: 'Authorization', prefix: 'Bearer ', keyEntryId: body.keyEntry.entryId });
    await expect(vault.open(body.keyEntry.entryId)).resolves.toMatchObject({ entryType: 'key', memberLabel: 'Analytics API key', discoverable: false, content: { value: KEY } });
    expect(JSON.stringify(vault.requests)).not.toContain(KEY);
  });

  it('uses an existing key by reference', async () => {
    const keyEntryId = await vault.addEntry(newKeySecret('Existing', KEY));
    await start();
    await expect(test({ headerName: 'Authorization', keyEntryId })).resolves.toMatchObject({ step: 'apikey-ok', hasKey: false });
    await step('tools');
    await save();
    expect(vault.sent('POST', '/mcp-servers')[0]!.body).toMatchObject({ keyEntryId });
    expect(vault.sent('POST', '/mcp-servers')[0]!.body).not.toHaveProperty('keyEntry');
  });

  it('takes the key of a pasted configuration without asking the server for a sign-in', async () => {
    await expect(start(configuration({ Authorization: `Bearer ${KEY}`, 'X-Region': 'eu' }))).resolves.toMatchObject({
      step: 'apikey', name: 'analytics', hasKey: true, headerName: 'Authorization', extraHeaderNames: ['X-Region'] });
    expect(provider.requests).toEqual([]);
    await expect(test({ headerName: 'Authorization' })).resolves.toMatchObject({ step: 'apikey-ok' });
  });

  it('lets the member choose between several key headers and keeps the rest as extra headers', async () => {
    provider.apiKey = { name: 'x-api-key', value: KEY };
    await expect(start(configuration({ 'X-Api-Key': KEY, 'X-Auth-Token': 'other' }))).resolves.toMatchObject({ step: 'apikey', headerName: '', headerOptions: ['X-Api-Key', 'X-Auth-Token'], hasKey: false });
    await expect(test({ headerName: 'X-Api-Key' })).resolves.toMatchObject({ step: 'apikey-ok', extraHeaderNames: ['X-Auth-Token'] });
  });

  it('asks for the key header only when the server offers no sign-in', async () => {
    await expect(start(configuration({ 'X-Custom': KEY }))).resolves.toMatchObject({ step: 'apikey', headerOptions: ['X-Custom'] });
    provider.once('POST /mcp', new Response('{}', { status: 200 }));
    await expect(start()).resolves.toMatchObject({ step: 'detecting', error: 'auth-not-required' });
    provider.once('POST /mcp', new Response(null, { status: 503 }));
    await expect(start()).resolves.toMatchObject({ step: 'detecting', error: 'detect-failed' });
  });

  it('refuses a local address, a command and a header the transport sets', async () => {
    for (const source of ['https://localhost/mcp', 'http://mcp.example.com/mcp', '{"mcpServers":{"a":{"command":"npx"}}}'])
      await expect(send({ type: 'workspace/mcp-add-start', source })).rejects.toThrow('invalid');
    await start();
    await expect(test({ headerName: 'Cookie', value: KEY })).rejects.toThrow('invalid');
    expect(flow.view()?.step).toBe('apikey');
  });
});

describe('an offer of the web panel', () => {
  const offer = (url = MCP_URL) => flow.offer({ url, name: 'Analytics' });

  it('waits uncontacted until the member continues', async () => {
    await expect(offer(`${MCP_URL}?tenant=secret-tenant`)).resolves.toBe(true);
    expect(view()).toMatchObject({ step: 'offered', host: 'mcp.example.com', address: `${MCP_URL}?tenant=…`, name: 'Analytics' });
    expect(JSON.stringify(view())).not.toContain('secret-tenant');
    expect([...provider.requests, ...provider.launched]).toEqual([]);
    await offer();
    await expect(step('accept-offer')).resolves.toMatchObject({ step: 'signin', signIn: { authorizationServer: 'auth.example.com' } });
    expect(provider.launched).toEqual([]);
    await expect(send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'accept-offer' })).rejects.toThrow('invalid');
  });

  it.each(['http://mcp.example.com/mcp', 'https://localhost/mcp', 'https://192.0.2.1/mcp', 'https://user:secret@mcp.example.com/mcp', 'javascript:alert(1)',
    JSON.stringify({ mcpServers: { a: { url: MCP_URL, headers: { Authorization: 'Bearer x' } } } })])('refuses %s', async url => {
    await expect(offer(url)).resolves.toBe(false);
    expect(flow.view()).toBeNull();
  });

  it('never replaces the work of the member, only an older offer', async () => {
    await start();
    const { flowId } = view();
    await expect(offer()).resolves.toBe(false);
    expect(view()).toMatchObject({ flowId, step: 'signin' });
    flow.discard();
    await offer();
    await expect(offer('https://other.example.com/mcp')).resolves.toBe(true);
    expect(view().host).toBe('other.example.com');
  });

  it('is dropped after two minutes and on lock', async () => {
    let now = Date.now();
    platform.clock.now = () => now;
    await offer();
    now += 2 * 60_000;
    expect(flow.view()).toBeNull();
    await offer();
    vault.lock();
    expect(flow.view()).toBeNull();
  });
});

describe('saving', () => {
  const ready = async () => { await start(); await step('sign-in'); await step('tools'); };

  it('repeats an unknown outcome with the identical request, so one server exists', async () => {
    await ready();
    vault.failAfter('POST', '/mcp-servers');
    await expect(save()).resolves.toMatchObject({ step: 'tools', error: 'save-failed', saved: null });
    const { saved: target } = await save();
    const [first, second] = vault.sent('POST', '/mcp-servers');
    expect(second!.body).toEqual(first!.body);
    expect([...vault.servers.keys()]).toEqual([target!.entryId]);
  });

  it('sends the same request again even after the name changed, so no second server appears', async () => {
    await ready();
    vault.failAfter('POST', '/mcp-servers');
    await save();
    const { saved: target } = await save({ name: 'Renamed' });
    const [first, second] = vault.sent('POST', '/mcp-servers');
    expect(second!.body).toEqual(first!.body);
    expect([...vault.servers.keys()]).toEqual([target!.entryId]);
    expect((await vault.read(target!.entryId)).secret.memberLabel).not.toBe('Renamed');
  });

  it('does not revoke the tokens of a server that may be stored', async () => {
    await ready();
    vault.failAfter('POST', '/mcp-servers');
    await save();
    await send({ type: 'workspace/mcp-add-step', flowId: view().flowId, action: 'discard' });
    await new Promise(resolve => setTimeout(resolve));
    expect(provider.sent('/revoke')).toEqual([]);
  });

  it('refuses a catalog that is too large to be shown in full', async () => {
    provider.tools = Array.from({ length: 1001 }, (_, index) => ({ name: `tool-${index}` }));
    provider.pageSize = 2000;
    await start();
    await step('sign-in');
    await expect(step('tools')).resolves.toMatchObject({ step: 'connected', error: 'tools-too-many', tools: null });
  });

  it('keeps the icon the member chose and otherwise takes the one of the service', async () => {
    vault.icons.set('mcp.example.com', '99999999-9999-4999-8999-999999999999');
    await ready();
    const automatic = await save();
    await expect(vault.read(automatic.saved!.entryId)).resolves.toMatchObject({ secret: { icon: { kind: 'publicAsset' } } });
    await ready();
    const chosen = await save({ icon: 'dns' });
    await expect(vault.read(chosen.saved!.entryId)).resolves.toMatchObject({ secret: { icon: { kind: 'glyph', value: 'dns' } } });
  });
});
