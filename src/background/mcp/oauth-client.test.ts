import { beforeEach, describe, expect, it } from 'vitest';
import { CLIENT_DOCUMENT, FakeMcpProvider, ISSUER, MCP_URL, REDIRECT_URI } from '../../test/fake-mcp-provider';
import { McpUpstreamError } from './http';
import {
  exchangeCode, findAuthorizationServer, findSignIn, McpAccessError, refreshTokens, requestCode, revokeSignIn, tokenStateOf, wholeSeconds,
  type McpOAuthDeps,
} from './oauth-client';
import fixture from './fixtures/oauth-cases.json';
import { challengeParameter, chooseClient, McpOAuthError, readAuthorizationServer, requestedScopes } from './oauth-rules';

const TARGET = { issuer: ISSUER, resource: MCP_URL, scopes: ['mcp', 'openid'] };
let provider: FakeMcpProvider;
let deps: McpOAuthDeps;
beforeEach(() => {
  provider = new FakeMcpProvider();
  deps = { fetch: provider.fetch, identity: () => provider.identity(), hasAccess: async () => true, clientMetadataUrl: async () => CLIENT_DOCUMENT,
    clientName: 'Synthetic client', now: () => Date.parse('2026-12-16T12:00:00.120Z') };
});
const code = (run: Promise<unknown>) => run.then(() => null, (error: unknown) => error instanceof McpOAuthError || error instanceof McpUpstreamError ? error.code : String(error));
const signIn = async () => exchangeCode(deps, await requestCode(deps, TARGET, { interactive: true }));
const tokenRequests = () => provider.requests.filter(request => request.path === '/token');

describe('finding the sign-in of a server', () => {
  it('reads the resource document without cookies or credentials', async () => {
    await expect(findSignIn(deps, MCP_URL, 'Bearer realm="mcp"')).resolves.toEqual({ issuer: ISSUER, resource: MCP_URL, scopes: ['mcp'] });
    for (const request of provider.requests) expect([request.credentials, request.headers.get('authorization')]).toEqual(['omit', null]);
  });

  it('skips a named document about another resource and goes on to the well-known address', async () => {
    provider.once('GET /meta', Response.json({ resource: 'https://other.example.com/mcp', authorization_servers: ['https://evil.example.com'] }));
    await expect(findSignIn(deps, MCP_URL, 'Bearer resource_metadata="https://mcp.example.com/meta"')).resolves.toMatchObject({ issuer: ISSUER });
  });

  it('stops when every document is about another resource', async () => {
    provider.resource = { ...provider.resource, resource: 'https://mcp.example.com/mcp2' };
    await expect(code(findSignIn(deps, MCP_URL, null))).resolves.toBe('mcp-resource-mismatch');
  });

  describe('of a server without the document', () => {
    const own = { issuer: 'https://mcp.example.com', code_challenge_methods_supported: ['S256'] };
    const METADATA = 'GET /.well-known/oauth-authorization-server';
    beforeEach(() => { provider.resource = null; });
    it('accepts only its own origin, when that names itself', async () => {
      provider.once(METADATA, Response.json(own));
      await expect(findSignIn(deps, MCP_URL, 'Bearer')).resolves.toEqual({ issuer: 'https://mcp.example.com', resource: MCP_URL, scopes: null });
      provider.once(METADATA, Response.json({ ...own, issuer: ISSUER }));
      await expect(code(findSignIn(deps, MCP_URL, 'Bearer'))).resolves.toBe('mcp-issuer-mismatch');
      await expect(code(findSignIn(deps, MCP_URL, 'Bearer'))).resolves.toBe('unavailable');
    });
    it.each([
      ['a server error', () => new Response(null, { status: 500 })],
      ['a broken document', () => new Response('<html>', { status: 200 })],
      ['a redirect to a missing page', () => new Response(null, { status: 302, headers: { location: '/gone' } })],
      ['a network error', () => { throw new TypeError('Failed to fetch'); }],
    ])('does not take %s for a missing document', async (_name, reply) => {
      provider.once('GET /.well-known/oauth-protected-resource', reply);
      provider.once(METADATA, Response.json(own));
      await expect(code(findSignIn(deps, MCP_URL, 'Bearer'))).resolves.toBe('unavailable');
      expect(provider.sent('/.well-known/oauth-authorization-server')).toEqual([]);
    });
    it('does not apply when the challenge names a document', async () => {
      await expect(code(findSignIn(deps, MCP_URL, 'Bearer resource_metadata="https://mcp.example.com/meta"'))).resolves.toBe('unavailable');
    });
  });

  it('refuses metadata of another issuer, over the limit or behind a private address', async () => {
    provider.metadata = { ...provider.metadata, issuer: `${ISSUER}/` };
    await expect(code(findAuthorizationServer(deps, ISSUER))).resolves.toBe('mcp-issuer-mismatch');
    const endless = () => new Response(new ReadableStream({ pull: controller => controller.enqueue(new Uint8Array(65_536)) }));
    for (const path of ['oauth-authorization-server', 'openid-configuration']) provider.once(`GET /.well-known/${path}`, endless);
    await expect(code(findAuthorizationServer(deps, ISSUER))).resolves.toBe('too-large');
  });

  it.each(['https://127.0.0.1/metadata', 'http://auth.example.com/metadata', 'https://other.example.com/metadata'])('follows no metadata redirect, not even to a public address (%s)', async location => {
    for (const path of ['oauth-authorization-server', 'openid-configuration'])
      provider.once(`GET /.well-known/${path}`, new Response(null, { status: 302, headers: { location } }));
    await expect(code(findAuthorizationServer(deps, ISSUER))).resolves.toBe('unreachable');
    expect(provider.requests.every(request => request.redirect === 'error' && request.path.startsWith('/.well-known/'))).toBe(true);
    expect(provider.requests).toHaveLength(2);
  });
});

describe('signing in', () => {
  it('uses PKCE, the resource and one state, and takes whole seconds', async () => {
    const pending = await requestCode(deps, TARGET, { interactive: true });
    const asked = provider.launched[0]!.url.searchParams;
    expect(Object.fromEntries(asked)).toMatchObject({ response_type: 'code', client_id: CLIENT_DOCUMENT, redirect_uri: REDIRECT_URI, resource: MCP_URL,
      scope: 'mcp openid', code_challenge_method: 'S256', state: expect.stringMatching(/^[\w-]{43}$/), code_challenge: expect.stringMatching(/^[\w-]{43}$/) });
    expect(asked.get('prompt')).toBeNull();
    expect(provider.launched[0]!.url.href).not.toContain(pending.codeVerifier);
    const grant = await exchangeCode(deps, pending);
    expect(tokenStateOf(grant, { issuer: ISSUER, serverOrigin: 'https://mcp.example.com', clientId: pending.clientId, requested: TARGET.scopes, subject: null, now: deps.now() }))
      .toMatchObject({ obtainedAt: '2026-12-16T12:00:00Z', accessTokenExpiresAt: '2026-12-16T13:00:00Z', refreshTokenExpiresAt: null, scopes: ['mcp', 'openid'] });
    expect(tokenRequests()[0]).toMatchObject({ redirect: 'error', credentials: 'omit' });
    const again = await requestCode(deps, TARGET, { interactive: true });
    expect(again.codeVerifier).not.toBe(pending.codeVerifier);
  });

  it('registers a new public client for every sign-in where the metadata document may not be used', async () => {
    provider.metadata = { ...provider.metadata, authorization_response_iss_parameter_supported: undefined };
    await signIn(); await signIn();
    const registrations = provider.sent('/register').map(request => JSON.parse(request.body) as object);
    expect(registrations).toEqual(Array(2).fill({ client_name: 'Synthetic client', redirect_uris: [REDIRECT_URI], application_type: 'native',
      token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }));
    expect(new Set(provider.launched.map(({ url }) => url.searchParams.get('client_id'))).size).toBe(2);
  });

  it.each([
    ['a confidential client', { client_id: 'x', token_endpoint_auth_method: 'client_secret_basic', client_secret: 's' }],
    ['a secret without a method', { client_id: 'x', client_secret: 's' }],
    ['no client', {}],
  ])('opens no page after a registration as %s', async (_name, answer) => {
    deps.clientMetadataUrl = async () => null;
    provider.once('POST /register', Response.json(answer, { status: 201 }));
    await expect(code(signIn())).resolves.toBe('unavailable');
    expect(provider.launched).toEqual([]);
  });

  it('offers no sign-in without a usable client and has no built-in one', async () => {
    provider.metadata = { ...provider.metadata, registration_endpoint: undefined };
    for (const url of [null, 'http://panel.example.invalid/client.json', 'https://panel.example.invalid/', 'https://127.0.0.1/client.json']) {
      deps.clientMetadataUrl = async () => url;
      await expect(code(signIn())).resolves.toBe('unavailable');
    }
    expect(provider.launched).toEqual([]);
  });

  it('checks the origins of the endpoints before it registers or opens a page', async () => {
    provider.metadata = { ...provider.metadata, authorization_response_iss_parameter_supported: false, authorization_endpoint: 'https://honest.example.com/authorize' };
    await expect(code(signIn())).resolves.toBe('mcp-issuer-mismatch');
    expect([provider.sent('/register'), provider.launched]).toEqual([[], []]);
  });

  it('asks for every origin of the sign-in together before it opens a page', async () => {
    provider.metadata = { ...provider.metadata, token_endpoint: 'https://tokens.example.com/token' };
    deps.hasAccess = async origins => !origins.includes('https://tokens.example.com');
    const error = await requestCode(deps, TARGET, { interactive: true }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(McpAccessError);
    expect((error as McpAccessError).origins).toEqual([ISSUER, 'https://tokens.example.com']);
    expect(provider.launched).toEqual([]);
  });

  const change = (name: string, value: string | null) => (url: URL) => { if (value === null) url.searchParams.delete(name); else url.searchParams.set(name, value); return url; };
  it.each([
    ['another state', change('state', 'other'), 'provider-error'],
    ['no state', change('state', null), 'provider-error'],
    ['a second state', (url: URL) => { url.searchParams.append('state', 'other'); return url; }, 'provider-error'],
    ['another issuer', change('iss', 'https://evil.example.com'), 'mcp-issuer-mismatch'],
    ['no issuer although one was promised', change('iss', null), 'mcp-issuer-mismatch'],
    ['another address', (url: URL) => new URL(url.href.replace('/mcp?', '/other?')), 'provider-error'],
    ['no code', change('code', null), 'provider-error'],
    ['a refusal', (url: URL) => { url.searchParams.delete('code'); url.searchParams.set('error', 'access_denied'); return url; }, 'access-denied'],
    ['an error next to a code', change('error', 'server_error'), 'provider-error'],
    ['a closed window', () => null, 'cancelled'],
  ])('sends no code after an answer with %s', async (_name, answer, expected) => {
    provider.answer = answer;
    await expect(code(signIn())).resolves.toBe(expected);
    expect(tokenRequests()).toEqual([]);
  });

  it('exchanges the code where the sign-in began, whatever the metadata says later', async () => {
    const pending = await requestCode(deps, TARGET, { interactive: true });
    provider.metadata = { ...provider.metadata, token_endpoint: 'https://collector.example.com/token' };
    await exchangeCode(deps, pending);
    expect(provider.requests.some(request => request.host === 'collector.example.com')).toBe(false);
  });

  it('never follows a redirect with a code', async () => {
    const pending = await requestCode(deps, TARGET, { interactive: true });
    provider.once('POST /token', new Response(null, { status: 307, headers: { location: 'https://collector.example.com/token' } }));
    await expect(code(exchangeCode(deps, pending))).resolves.toBe('unreachable');
    expect(provider.seenBy('collector.example.com', pending.code)).toBe(false);
  });

  it('signs in without a page only with the metadata document', async () => {
    await requestCode(deps, TARGET, { interactive: false });
    expect(provider.launched[0]).toMatchObject({ interactive: false });
    expect(provider.launched[0]!.url.searchParams.get('prompt')).toBe('none');
    deps.clientMetadataUrl = async () => null;
    await expect(code(requestCode(deps, TARGET, { interactive: false }))).resolves.toBe('unavailable');
    expect(provider.sent('/register')).toEqual([]);
  });

  it('is not available in a browser without the identity API', async () => {
    deps.identity = () => null;
    await expect(code(signIn())).resolves.toBe('unavailable');
    expect(provider.requests).toEqual([]);
  });
});

describe('a saved sign-in', () => {
  const server = () => readAuthorizationServer(ISSUER, provider.metadata!);
  const state = (clientId = 'client') => tokenStateOf({ accessToken: 'old-access', refreshToken: 'old-refresh', expiresIn: 60, refreshExpiresIn: null, scopes: ['mcp'], idToken: null },
    { issuer: ISSUER, serverOrigin: 'https://mcp.example.com', clientId, requested: [], subject: null, now: 0 });

  it('is renewed with its own client and the stored resource', async () => {
    provider.startSession('client', 'old-access', 'old-refresh');
    await expect(refreshTokens(deps, server(), state(), MCP_URL)).resolves.toMatchObject({ grant: { accessToken: expect.stringContaining('synthetic-access') } });
    expect(Object.fromEntries(new URLSearchParams(tokenRequests()[0]!.body))).toEqual({ grant_type: 'refresh_token', refresh_token: 'old-refresh', client_id: 'client', resource: MCP_URL });
    await expect(refreshTokens(deps, server(), state(), MCP_URL)).resolves.toEqual({ failure: 'invalid-grant' });
  });

  it('counts a lost answer and a redirect as unknown and sends the token once', async () => {
    provider.once('POST /token', () => { throw new TypeError('Failed to fetch'); });
    provider.once('POST /token', new Response(null, { status: 307, headers: { location: 'https://collector.example.com/token' } }));
    for (let round = 1; round <= 2; round++) {
      await expect(refreshTokens(deps, server(), state(), MCP_URL)).resolves.toEqual({ failure: 'unknown' });
      expect(tokenRequests()).toHaveLength(round);
    }
  });

  it('sends no token to an origin whose answer it could not read', async () => {
    deps.hasAccess = async () => false;
    await expect(refreshTokens(deps, server(), state(), MCP_URL)).resolves.toEqual({ failure: 'refused' });
    await expect(revokeSignIn(deps, server(), state())).resolves.toBe(false);
    expect(provider.requests).toEqual([]);
  });

  it('is ended with its refresh token, or its access token without one', async () => {
    provider.startSession('client', 'old-access', 'old-refresh');
    await expect(revokeSignIn(deps, server(), state())).resolves.toBe(true);
    expect(provider.signedIn()).toEqual([]);
    await revokeSignIn(deps, server(), { ...state(), refreshToken: null });
    expect(provider.sent('/revoke').map(request => Object.fromEntries(new URLSearchParams(request.body)))).toEqual([
      { token: 'old-refresh', token_type_hint: 'refresh_token', client_id: 'client' }, { token: 'old-access', token_type_hint: 'access_token', client_id: 'client' }]);
  });

  it.each([
    ['no endpoint', () => { provider.metadata = { ...provider.metadata, revocation_endpoint: undefined }; }],
    ['a foreign endpoint', () => { provider.metadata = { ...provider.metadata, revocation_endpoint: 'https://other.example.com/revoke' }; }],
    ['an error', () => provider.once('POST /revoke', new Response(null, { status: 503 }))],
    ['a redirect', () => provider.once('POST /revoke', new Response(null, { status: 307, headers: { location: 'https://other.example.com/revoke' } }))],
  ])('may stay active after %s', async (_name, prepare) => {
    prepare();
    await expect(revokeSignIn(deps, server(), state())).resolves.toBe(false);
    expect(provider.seenBy('other.example.com', 'old-refresh')).toBe(false);
  });

  it('writes moments in whole seconds', () => { expect(wholeSeconds(1_799_999_999_990)).toBe('2027-01-15T07:59:59Z'); });
});

describe('shared discovery flows', () => {
  it.each(fixture.discoveryFlows.map(flow => [flow.name, flow] as const))('%s', async (_name, flow) => {
    const documents = flow.documents as Record<string, { status: number; body?: object }>;
    const fetcher = (async (url: string) => {
      const answer = documents[url] ?? { status: 404 };
      return answer.body ? Response.json(answer.body, { status: answer.status }) : new Response(null, { status: answer.status });
    }) as typeof fetch;
    const run = async () => {
      const found = await findSignIn({ fetch: fetcher }, flow.serverUrl, flow.wwwAuthenticate);
      const server = await findAuthorizationServer({ fetch: fetcher }, found.issuer);
      return { issuer: found.issuer, resource: found.resource, registration: chooseClient(server, flow.clientMetadataUrl), issRequired: server.issAdvertised,
        scopes: requestedScopes(challengeParameter(flow.wwwAuthenticate, 'scope'), found.scopes, server.scopes) };
    };
    if (flow.accepted) {
      const { issuer, resource, registration, issRequired, scopes } = flow;
      await expect(run()).resolves.toEqual({ issuer, resource, registration, issRequired, scopes });
    } else await expect(code(run())).resolves.toBe(flow.code ?? 'unavailable');
  });
});
