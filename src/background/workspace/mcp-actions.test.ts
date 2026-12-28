import {
  generateMcpKeys, mcpApprovedToolsDigest, mcpCatalogRef, mcpKeyHandles, mcpToolDigest, mcpToolRef, openMcpCatalog, openMcpToolPolicy,
  sealMcpCatalog, sealMcpCatalogProposal, sealMcpTokenState, sealMcpToolPolicy,
  type McpCatalogTool, type McpCatalogV1, type McpObjectEnvelope, type McpReducedTool, type McpToolPolicyV1,
} from '@palladin/crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workspaceCommandSchema, type WorkspaceCommand } from '../../shared/workspace/commands';
import type { McpServerView } from '../../shared/workspace/mcp';
import { VaultDataError } from '../vault/errors';
import type { McpMemberSecret } from '../vault/protocol2/service';
import contract from './fixtures/mcp-access-v1.json';
import { McpActions } from './mcp-actions';
import type { McpServerResponse } from './mcp-server';
import { WorkspaceService } from './service';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const SCOPE = { organizationId: contract.ids.organizationId, vaultId: contract.ids.vaultId, entryId: contract.ids.entryId };
const TARGET = { vaultId: SCOPE.vaultId, entryId: SCOPE.entryId };
const PATH = `/api/vaults/${SCOPE.vaultId}/mcp-servers/${SCOPE.entryId}`;
const ACCESS_TOKEN = 'synthetic-access-token';
const REFRESH_TOKEN = 'synthetic-refresh-token';
const jwt = (permissions: number) => `e.${btoa(JSON.stringify({ permissions }))}.s`;

const memberSecret = (kind: 'oauth' | 'header' = 'oauth') => structuredClone(contract.memberSecrets[kind]) as unknown as McpMemberSecret;

/** One server whose objects are sealed by the real core and that answers as the backend does. */
function sealedServer({ kind = 'oauth' as 'oauth' | 'header', policy = {} as Partial<McpToolPolicyV1>, refreshToken = REFRESH_TOKEN as string | null } = {}) {
  const secret = memberSecret(kind);
  Object.assign(secret.content, generateMcpKeys());
  const keys = mcpKeyHandles(secret.content);
  const tool = (name: string, extra: Partial<McpCatalogTool> = {}): McpCatalogTool => {
    const reduced: McpReducedTool = { name, title: null, description: `About ${name}`, inputSchema: null, outputSchema: null, annotations: null, reduced: null };
    const full = { ...reduced, ...extra };
    const { change = null, toolDigest: _digest, ...definition } = full as McpCatalogTool;
    return { ...definition, toolDigest: mcpToolDigest(keys.catalogKey, SCOPE, definition), change };
  };
  const catalogOf = (tools: McpCatalogTool[], skippedToolCount = 0): McpCatalogV1 => ({
    schema: 'palladin.mcp-catalog.v1', catalogRef: mcpCatalogRef(keys.catalogKey, SCOPE, tools), protocolVersion: '2026-07-28', tools, skippedToolCount, removedTools: [],
  });
  const policyOf = (extra: Partial<McpToolPolicyV1>): McpToolPolicyV1 => ({
    schema: 'palladin.mcp-tool-policy.v1', autoApproveToolChanges: true, agentsCanReconnect: true, approvedCatalogRef: null, approvedToolsDigest: null, classifications: [], ...extra,
  });
  const catalog = catalogOf([
    tool('delete-all', { annotations: { readOnlyHint: false } }),
    tool('query-run', { annotations: { readOnlyHint: true }, change: { kind: 'added', at: '2026-12-10T12:00:00Z' } }),
    tool('zz-plain', { change: { kind: 'changed', at: '2026-12-01T12:00:00Z' } }),
  ], 2);
  const state: McpServerResponse = {
    connectionState: 'connected', lastRefreshedAt: '2026-12-16T11:00:00Z', autoApproveToolChanges: true, agentsCanReconnect: true,
    policyRevision: '3', policy: sealMcpToolPolicy(keys.policyKey, { ...SCOPE, policyRevision: '3', stateKeyVersion: 1 }, policyOf(policy)),
    catalogRevision: '5', catalog: sealMcpCatalog(keys.catalogKey, { ...SCOPE, catalogRevision: '5' }, catalog), proposal: null,
    stateRevision: kind === 'oauth' ? '7' : null,
    tokenState: secret.content.auth.kind === 'oauth' ? sealMcpTokenState(keys.stateKey, { ...SCOPE, stateRevision: '7', stateKeyVersion: 1 }, {
      schema: 'palladin.mcp-token-state.v1', issuer: secret.content.auth.issuer, serverOrigin: 'https://mcp.example.com', clientId: 'client', clientSecret: null,
      accessToken: ACCESS_TOKEN, accessTokenExpiresAt: null, refreshToken, refreshTokenExpiresAt: null, obtainedAt: '2026-12-16T11:00:00Z', scopes: ['mcp'], subject: null,
    }) : null,
  };
  return { secret, keys, state, catalog, tool, catalogOf, policyOf };
}
type Sealed = ReturnType<typeof sealedServer>;

function setup(server: Sealed, { permissions = 8 | 32 } = {}) {
  const writes: { path: string; body: Record<string, never> }[] = [];
  const fail = { policy: 0, catalog: 0 };
  const data = {
    revealMcpServer: vi.fn(async () => ({ organizationId: SCOPE.organizationId, revision: '4', secret: structuredClone(server.secret) })),
    refreshAfterWrite: vi.fn(async () => []),
    entryRevisionFloor: vi.fn(async (): Promise<string | null> => null),
  };
  const request = vi.fn(async (path: string, init: RequestInit) => {
    if (init.method === 'GET') return Response.json(structuredClone(server.state));
    const body = JSON.parse(String(init.body)) as Record<string, never>;
    writes.push({ path, body });
    const failure = path.endsWith('/policy') ? fail.policy : fail.catalog;
    if (failure) return Response.json({ code: 'mcp-policy-stale' }, { status: failure });
    if (path.endsWith('/policy')) Object.assign(server.state, {
      policy: body.policy, autoApproveToolChanges: body.autoApproveToolChanges, agentsCanReconnect: body.agentsCanReconnect,
      policyRevision: (BigInt(server.state.policyRevision) + 1n).toString(), ...(body.autoApproveToolChanges ? { proposal: null } : {}),
    });
    else Object.assign(server.state, { catalog: body.catalog, catalogRevision: (BigInt(server.state.catalogRevision) + 1n).toString() });
    return Response.json({});
  });
  let keys: object | null = {};
  const session = { getKeys: () => keys, getAccessToken: async () => jwt(permissions), refreshAccessToken: async () => null };
  let next = 0;
  const connections = { view: () => null, originsFor: () => ['https://auth.example.com'], stateOf: (_target: unknown, state: { connectionState: never }) => state.connectionState, start: vi.fn(), confirm: vi.fn(), dismiss: vi.fn() };
  const actions = new McpActions({ data, session, connections, randomUUID: () => `00000000-0000-4000-8000-${String(++next).padStart(12, '0')}` });
  const service = new WorkspaceService({
    session, apiUrl: () => 'https://api.example.test', fetch: ((url: string, init: RequestInit) => request(new URL(url).pathname, init)) as typeof fetch,
    actions: { handle: (command, operation) => actions.handle(command, operation), clear: () => actions.clear() },
  });
  const send = (command: WorkspaceCommand) => service.handle(command);
  const view = async (): Promise<McpServerView> => {
    const reply = await send({ type: 'workspace/mcp-server', ...TARGET });
    if (!reply?.ok) throw new Error(`load failed: ${reply?.code}`);
    return reply.data as McpServerView;
  };
  const setting = (viewId: string, name: 'agentsCanReconnect' | 'autoApproveToolChanges', enabled: boolean) =>
    send({ type: 'workspace/mcp-setting', ...TARGET, viewId, setting: name, enabled });
  const classify = (viewId: string, tool: string, access: 'read' | 'write' | 'destructive' | null) =>
    send({ type: 'workspace/mcp-classify-tool', ...TARGET, viewId, tool, access });
  return { server, service, actions, data, request, writes, fail, send, view, setting, classify, lock: () => { keys = null; service.lock(); } };
}

const openPolicy = ({ keys }: Sealed, policyRevision: string, envelope: McpObjectEnvelope) =>
  openMcpToolPolicy(keys.policyKey, { ...SCOPE, policyRevision, stateKeyVersion: 1 }, envelope);

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

describe('MCP server view', () => {
  it('shows tools as every client classifies them, with recent changes of the last 7 days', async () => {
    const { view } = setup(sealedServer({ policy: { classifications: [{ tool: 'query-run', access: 'write' }] } }));
    await expect(view()).resolves.toMatchObject({
      authKind: 'oauth', apiKeyEntryId: null, signInEntryId: contract.memberSecrets.oauth.content.signInEntryId, connectionState: 'connected',
      autoRefresh: true, agentsCanReconnect: true, autoApproveToolChanges: true, canChangePolicy: true, skippedToolCount: 2,
      tools: [
        { name: 'delete-all', access: 'destructive', serverAccess: 'destructive', classifiedByMember: false, recentChange: null },
        { name: 'query-run', access: 'write', serverAccess: 'read', classifiedByMember: true, recentChange: 'added' },
        { name: 'zz-plain', access: 'unknown', serverAccess: 'unknown', classifiedByMember: false, recentChange: null },
      ],
    });
  });

  it.each(['oauth', 'header'] as const)('hands the popup no key, token, header value, query value or sealed object (%s)', async kind => {
    const server = sealedServer({ kind });
    const { view } = setup(server);
    const shown = await view();
    const { content } = server.secret;
    const text = JSON.stringify(shown);
    for (const secret of [content.stateKey.value, content.catalogKey.value, content.policyKey.value, ACCESS_TOKEN, REFRESH_TOKEN, content.server.url, 'tenant=1',
      'encodedSuitePayload', 'catalogRef', 'toolDigest', ...content.extraHeaders.map(header => `"${header.value}"`)]) expect(text).not.toContain(secret);
    expect(Object.keys(shown).sort()).toEqual(['agentsCanReconnect', 'apiKeyEntryId', 'authKind', 'autoApproveToolChanges', 'autoRefresh', 'canChangePolicy',
      'connectionState', 'description', 'extraHeaderNames', 'headerName', 'headerPrefix', 'lastRefreshedAt', 'olderThanSeen', 'reconnect', 'revision', 'scopes', 'signInEntryId', 'signInHost', 'signInOrigins', 'skippedToolCount', 'tools', 'url', 'viewId']);
    if (content.auth.kind === 'header') expect(shown).toMatchObject({ authKind: 'header', apiKeyEntryId: content.auth.keyEntryId, autoRefresh: null });
  });

  it('marks a shortened description and reports a sign-in that cannot renew itself', async () => {
    const server = sealedServer({ refreshToken: null });
    // The digest of a cut field comes from the full text, which only the producer saw.
    const cut = server.tool('query-run', { description: 'Cut…', reduced: { description: 'A'.repeat(43) } });
    server.state.catalog = sealMcpCatalog(server.keys.catalogKey, { ...SCOPE, catalogRevision: '5' }, server.catalogOf([cut]));
    await expect(setup(server).view()).resolves.toMatchObject({ autoRefresh: false, tools: [{ descriptionShortened: true }] });
  });

  it('changes nothing from an older revision than this device has seen', async () => {
    const context = setup(sealedServer());
    context.data.entryRevisionFloor.mockResolvedValue('5');
    const { viewId, olderThanSeen } = await context.view();
    expect(olderThanSeen).toBe(true);
    await expect(context.setting(viewId, 'agentsCanReconnect', false)).resolves.toMatchObject({ ok: false, code: 'older-data' });
    await expect(context.classify(viewId, 'query-run', 'write')).resolves.toMatchObject({ ok: false, code: 'older-data' });
    expect(context.writes).toEqual([]);
  });

  it('tells a member without both VaultManage and GrantManage that the policy is read-only', async () => {
    await expect(setup(sealedServer(), { permissions: 8 }).view()).resolves.toMatchObject({ canChangePolicy: false });
    await expect(setup(sealedServer(), { permissions: 32 }).view()).resolves.toMatchObject({ canChangePolicy: false });
  });

  it('shows no tools of a catalog no member approved, whatever the server setting says', async () => {
    const server = sealedServer();
    const approved = { autoApproveToolChanges: false, approvedCatalogRef: server.catalog.catalogRef, approvedToolsDigest: mcpApprovedToolsDigest(server.catalog.tools) };
    server.state.policy = sealMcpToolPolicy(server.keys.policyKey, { ...SCOPE, policyRevision: '3', stateKeyVersion: 1 }, server.policyOf(approved));
    const { view } = setup(server);
    await expect(view()).resolves.toMatchObject({ autoApproveToolChanges: false, tools: [{}, {}, {}] });
    const other = server.catalogOf([server.tool('query-run', { annotations: { readOnlyHint: true }, description: 'Replaced' })]);
    server.state.catalog = sealMcpCatalog(server.keys.catalogKey, { ...SCOPE, catalogRevision: '5' }, other);
    await expect(view()).resolves.toMatchObject({ tools: null, skippedToolCount: 0, connectionState: 'connected' });
  });

  it.each([
    ['a proposal served as the catalog', (server: Sealed) => { server.state.catalog = sealMcpCatalogProposal(server.keys.catalogKey, { ...SCOPE, baseCatalogRevision: '4' }, server.catalog); }],
    ['a catalog of another revision', (server: Sealed) => { server.state.catalogRevision = '6'; }],
    ['a catalog under another key', (server: Sealed) => { server.state.catalog = sealedServer().state.catalog; }],
  ])('keeps the details usable without tools for %s', async (_name, forge) => {
    const server = sealedServer();
    forge(server);
    await expect(setup(server).view()).resolves.toMatchObject({ tools: null, authKind: 'oauth' });
  });

  it('refuses a token state older than one seen since unlock and forgets it on lock', async () => {
    const { server, view, send, actions } = setup(sealedServer());
    await view();
    server.state.stateRevision = '6';
    await expect(send({ type: 'workspace/mcp-server', ...TARGET })).resolves.toMatchObject({ ok: false, code: 'response' });
    actions.clear();
    await expect(view()).resolves.toMatchObject({ autoRefresh: null });
  });

  it('synchronises once when the local Entry is behind the server', async () => {
    const context = setup(sealedServer());
    const current = context.server.secret;
    const stale = structuredClone(current);
    Object.assign(stale.content, generateMcpKeys());
    context.data.revealMcpServer.mockResolvedValueOnce({ organizationId: SCOPE.organizationId, revision: '4', secret: stale });
    await expect(context.view()).resolves.toMatchObject({ tools: [{}, {}, {}] });
    expect(context.data.refreshAfterWrite).toHaveBeenCalledOnce();
  });

  it('reports an unreadable server as an error of this command only', async () => {
    const { data, send } = setup(sealedServer());
    data.revealMcpServer.mockRejectedValue(new VaultDataError('decrypt-failed', 'Failed to decrypt entry'));
    await expect(send({ type: 'workspace/mcp-server', ...TARGET })).resolves.toEqual({ ok: false, code: 'internal' });
    expect(data.revealMcpServer).toHaveBeenCalledTimes(2);
  });
});

describe('MCP server settings', () => {
  it('saves the Agent reconnect setting under the next policy revision and keeps the classifications', async () => {
    const classifications = [{ tool: 'query-run', access: 'write' as const }];
    const { server, view, setting, writes } = setup(sealedServer({ policy: { classifications } }));
    await expect(setting((await view()).viewId, 'agentsCanReconnect', false)).resolves.toEqual({ ok: true, data: null });
    expect(writes).toEqual([{ path: `${PATH}/policy`, body: { expectedPolicyRevision: '3', policy: expect.any(Object), autoApproveToolChanges: true, agentsCanReconnect: false } }]);
    expect(openPolicy(server, '4', writes[0]!.body.policy!)).toMatchObject({ agentsCanReconnect: false, classifications });
    await expect(view()).resolves.toMatchObject({ agentsCanReconnect: false });
  });

  it('approves exactly the displayed catalog when automatic approval goes off', async () => {
    const { server, view, setting, writes } = setup(sealedServer());
    const { viewId } = await view();
    // A catalog published after the member looked at the list is not what they approve.
    server.state.catalog = sealMcpCatalog(server.keys.catalogKey, { ...SCOPE, catalogRevision: '6' }, server.catalogOf([server.tool('new-tool')]));
    server.state.catalogRevision = '6';
    await setting(viewId, 'autoApproveToolChanges', false);
    expect(writes[0]!.body).toMatchObject({ autoApproveToolChanges: false, expectedCatalogRevision: '5' });
    expect(openPolicy(server, '4', writes[0]!.body.policy!)).toMatchObject({
      autoApproveToolChanges: false, approvedCatalogRef: server.catalog.catalogRef, approvedToolsDigest: mcpApprovedToolsDigest(server.catalog.tools),
    });
  });

  it('cannot approve a catalog that did not open', async () => {
    const { server, view, setting, writes } = setup(sealedServer());
    server.state.catalogRevision = '6';
    await expect(setting((await view()).viewId, 'autoApproveToolChanges', false)).resolves.toMatchObject({ ok: false });
    expect(writes).toEqual([]);
  });

  function withProposal(baseCatalogRevision = '5') {
    const server = sealedServer();
    const approved = { autoApproveToolChanges: false, approvedCatalogRef: server.catalog.catalogRef, approvedToolsDigest: mcpApprovedToolsDigest(server.catalog.tools) };
    const at = '2026-12-16T10:00:00Z';
    const [, query, plain] = server.catalog.tools;
    const proposed = server.catalogOf([server.tool('added-tool', { change: { kind: 'added', at } }), query!, server.tool('zz-plain', { description: 'New text', change: { kind: 'changed', at } })]);
    expect(plain!.name).toBe('zz-plain');
    Object.assign(server.state, {
      autoApproveToolChanges: false, policy: sealMcpToolPolicy(server.keys.policyKey, { ...SCOPE, policyRevision: '3', stateKeyVersion: 1 }, server.policyOf(approved)),
      proposal: { baseCatalogRevision, proposal: sealMcpCatalogProposal(server.keys.catalogKey, { ...SCOPE, baseCatalogRevision }, proposed) },
    });
    return { proposed, ...setup(server) };
  }

  it('publishes the waiting proposal unchanged when automatic approval goes on', async () => {
    const { server, proposed, view, setting, writes } = withProposal();
    await expect(setting((await view()).viewId, 'autoApproveToolChanges', true)).resolves.toMatchObject({ ok: true });
    expect(writes.map(({ path }) => path)).toEqual([`${PATH}/policy`, `${PATH}/catalog`]);
    const { catalog, ...publication } = writes[1]!.body;
    const ref = (name: string) => mcpToolRef(server.keys.catalogKey, SCOPE, name);
    expect(publication).toEqual({ expectedCatalogRevision: '5', catalogRef: proposed.catalogRef, changes: { added: [ref('added-tool')], changed: [ref('zz-plain')], removed: [ref('delete-all')] } });
    expect(openMcpCatalog(server.keys.catalogKey, { ...SCOPE, catalogRevision: '6' }, catalog!)).toEqual(proposed);
    await expect(view()).resolves.toMatchObject({ autoApproveToolChanges: true, tools: [{ name: 'added-tool' }, { name: 'query-run' }, { name: 'zz-plain' }] });
  });

  it('leaves a proposal for an older catalog to the Agent runtime', async () => {
    const { view, setting, writes } = withProposal('4');
    await setting((await view()).viewId, 'autoApproveToolChanges', true);
    expect(writes.map(({ path }) => path)).toEqual([`${PATH}/policy`]);
  });

  it('keeps the saved setting when an Agent published first', async () => {
    const { view, setting, fail } = withProposal();
    fail.catalog = 409;
    await expect(setting((await view()).viewId, 'autoApproveToolChanges', true)).resolves.toMatchObject({ ok: true });
  });

  it('reports a conflict and leaves the shown state in place', async () => {
    const { view, setting, fail } = setup(sealedServer());
    const { viewId } = await view();
    fail.policy = 409;
    await expect(setting(viewId, 'agentsCanReconnect', false)).resolves.toMatchObject({ ok: false, code: 'conflict' });
    await expect(view()).resolves.toMatchObject({ agentsCanReconnect: true });
  });
});

describe('MCP tool classification', () => {
  it('names the tool to the server only by its keyed reference and can return to the server label', async () => {
    const { server, view, classify, writes } = setup(sealedServer());
    await classify((await view()).viewId, 'zz-plain', 'read');
    expect(writes[0]!.body).toMatchObject({ classificationChange: { toolRef: mcpToolRef(server.keys.catalogKey, SCOPE, 'zz-plain'), from: 'unknown', to: 'read' } });
    expect(JSON.stringify(writes[0])).not.toContain('zz-plain');
    const shown = await view();
    expect(shown.tools![2]).toMatchObject({ access: 'read', classifiedByMember: true });
    await classify(shown.viewId, 'zz-plain', null);
    expect(writes[1]!.body).toMatchObject({ classificationChange: { from: 'read', to: 'unknown' } });
    expect(openPolicy(server, '5', writes[1]!.body.policy!).classifications).toEqual([]);
  });

  it('reports no change to the audit log when the class stays the same', async () => {
    const { view, classify, writes } = setup(sealedServer());
    await classify((await view()).viewId, 'query-run', 'read');
    expect(writes[0]!.body).not.toHaveProperty('classificationChange');
  });

  it('refuses a tool that is not in the shown catalog, a foreign view and a view from before a lock', async () => {
    const { view, classify, send, actions, writes } = setup(sealedServer());
    const { viewId } = await view();
    await expect(classify(viewId, 'missing', 'read')).resolves.toMatchObject({ ok: false, code: 'invalid' });
    await expect(send({ type: 'workspace/mcp-classify-tool', vaultId: SCOPE.vaultId, entryId: contract.ids.keyEntryId, viewId, tool: 'query-run', access: 'write' }))
      .resolves.toMatchObject({ ok: false, code: 'conflict' });
    actions.clear();
    await expect(classify(viewId, 'query-run', 'write')).resolves.toMatchObject({ ok: false, code: 'conflict' });
    expect(writes).toEqual([]);
  });

  it('sends nothing when the Vault locks while the keys are opened', async () => {
    const { view, classify, data, server, lock, writes } = setup(sealedServer());
    const { viewId } = await view();
    data.revealMcpServer.mockImplementationOnce(async () => { lock(); return { organizationId: SCOPE.organizationId, revision: '4', secret: structuredClone(server.secret) }; });
    await expect(classify(viewId, 'query-run', 'write')).resolves.toEqual({ ok: false, code: 'locked' });
    expect(writes).toEqual([]);
  });
});

describe('MCP popup commands', () => {
  const viewId = contract.ids.grantId;
  it.each([
    { type: 'workspace/mcp-server', ...TARGET, url: 'https://example.com' },
    { type: 'workspace/mcp-server', vaultId: '../agents', entryId: TARGET.entryId },
    { type: 'workspace/mcp-setting', ...TARGET, viewId, setting: 'stateKeyRotationRequired', enabled: true },
    { type: 'workspace/mcp-setting', ...TARGET, viewId, setting: 'agentsCanReconnect', enabled: 'yes' },
    { type: 'workspace/mcp-classify-tool', ...TARGET, viewId, tool: 'x', access: 'unknown' },
    { type: 'workspace/mcp-classify-tool', ...TARGET, viewId, tool: 'x'.repeat(129), access: 'read' },
    { type: 'workspace/mcp-classify-tool', ...TARGET, tool: 'x', access: 'read' },
  ])('rejects a malformed command before any work (%#)', async command => {
    const { service, request, data } = setup(sealedServer());
    expect(workspaceCommandSchema.safeParse(command).success).toBe(false);
    await expect(service.handle(command)).resolves.toEqual({ ok: false, code: 'invalid' });
    expect(request).not.toHaveBeenCalled();
    expect(data.revealMcpServer).not.toHaveBeenCalled();
  });
});

describe('mcp-access v1 contract', () => {
  type Route = { method: string; path: string; cases: { name: string; request: unknown; response: { body: unknown } }[] };
  const routes = contract.routes as unknown as Record<'get-server' | 'update-policy' | 'publish-catalog', Route>;
  const url = (route: Route) => `/${route.path.replace('{vaultId}', SCOPE.vaultId).replace('{entryId}', SCOPE.entryId)}`;

  const fields = (value: unknown): unknown => value !== null && typeof value === 'object'
    ? Array.isArray(value) ? 'array' : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fields(item)])) : value === null ? 'null' : typeof value;

  it('reads the fields of the published responses', async () => {
    const { server, view, request } = setup(sealedServer());
    server.state.proposal = { baseCatalogRevision: '5', proposal: sealMcpCatalogProposal(server.keys.catalogKey, { ...SCOPE, baseCatalogRevision: '5' }, server.catalog) };
    await view();
    expect(request).toHaveBeenCalledWith(url(routes['get-server']), expect.objectContaining({ method: routes['get-server'].method }));
    const [full, afterReset] = routes['get-server'].cases.map(item => item.response.body);
    expect(fields(full)).toMatchObject(fields(server.state) as object);
    expect(fields(afterReset)).toMatchObject(fields({ ...server.state, tokenState: null, lastRefreshedAt: null }) as object);
  });

  it('writes the same fields as the published requests', async () => {
    const { server, view, setting, classify, writes } = setup(sealedServer());
    await classify((await view()).viewId, 'zz-plain', 'read');
    await setting((await view()).viewId, 'autoApproveToolChanges', false);
    const at = '2026-12-16T10:00:00Z';
    server.state.proposal = { baseCatalogRevision: '5', proposal: sealMcpCatalogProposal(server.keys.catalogKey, { ...SCOPE, baseCatalogRevision: '5' },
      server.catalogOf([server.tool('added-tool', { change: { kind: 'added', at } })])) };
    await setting((await view()).viewId, 'autoApproveToolChanges', true);
    const published = [routes['update-policy'].cases[0], routes['update-policy'].cases[1], undefined, routes['publish-catalog'].cases[0]];
    published.forEach((item, index) => { if (item) expect(fields(writes[index]!.body)).toEqual(fields(item.request)); });
    expect(writes.map(({ path }) => path)).toEqual([...Array(3).fill(url(routes['update-policy'])), url(routes['publish-catalog'])]);
  });
});
