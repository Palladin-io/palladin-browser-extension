/** An MCP server and its authorization server behind a `fetch` with the browser's redirect rules. Tests script hostile answers. */
import { encodeBase64Url, encodeUtf8, sha256Digest } from '@palladin/crypto';
import type { McpIdentity } from '../background/mcp/oauth-client';

export const MCP_URL = 'https://mcp.example.com/mcp';
export const ISSUER = 'https://auth.example.com';
export const REDIRECT_URI = 'https://abcdefghijklmnop.chromiumapp.org/mcp';
export const CLIENT_DOCUMENT = 'https://panel.example.invalid/oauth/mcp/client.json';

export interface FakeRequest { method: string; url: string; host: string; path: string; headers: Headers; body: string; redirect: string | undefined; credentials: string | undefined }
type Reply = Response | ((request: FakeRequest) => Response | Promise<Response>);

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
export const jwt = (claims: object) => ['e30', encodeBase64Url(encodeUtf8(JSON.stringify(claims))), 'sig'].join('.');

export class FakeMcpProvider {
  readonly requests: FakeRequest[] = [];
  readonly launched: { url: URL; interactive: boolean }[] = [];
  tools: object[] = [{ name: 'query-run', description: 'Run a query', annotations: { readOnlyHint: true } }];
  pageSize = 2;
  apiKey: { name: string; value: string } | null = null;
  legacy = false;
  subject = 'synthetic-user-1';
  email: string | null = 'synthetic@example.invalid';
  /** The answer names nobody. */
  accountless = false;
  scopes = ['mcp', 'offline_access', 'openid'];
  resource: Record<string, unknown> | null = { resource: MCP_URL, authorization_servers: [ISSUER], scopes_supported: ['mcp'] };
  metadata: Record<string, unknown> | null = {
    issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, registration_endpoint: `${ISSUER}/register`,
    revocation_endpoint: `${ISSUER}/revoke`, code_challenge_methods_supported: ['S256'], scopes_supported: ['mcp', 'offline_access', 'openid'],
    authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
  };
  /** Changes what the provider sends back to the redirect address. */
  answer: (url: URL) => URL | null | Promise<URL | null> = url => url;
  private readonly scripts = new Map<string, Reply[]>();
  private readonly codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; resource: string; scopes: string[] }>();
  private readonly live = new Map<string, { clientId: string; access: string; refresh: string | null }>();
  private serial = 0;

  /** The next answer for `METHOD path`; several are used in turn. */
  once(target: string, reply: Reply): void { this.scripts.set(target, [...this.scripts.get(target) ?? [], reply]); }

  /** Requests that carried `text` anywhere. */
  seenBy(host: string, text: string): boolean {
    return this.requests.some(request => request.host === host && `${request.url}\n${[...request.headers].join('\n')}\n${decodeURIComponent(request.body)}`.includes(text));
  }
  sent(path: string): FakeRequest[] { return this.requests.filter(request => request.path === path); }
  signedIn(): { clientId: string; access: string; refresh: string | null }[] { return [...new Set(this.live.values())]; }
  endSession(token: string): void { const session = this.live.get(token); for (const [key, value] of this.live) if (value === session) this.live.delete(key); }
  startSession(clientId: string, access: string, refresh: string | null): void {
    const session = { clientId, access, refresh };
    this.live.set(access, session);
    if (refresh) this.live.set(refresh, session);
  }

  readonly fetch = (async (input: string, init: RequestInit = {}) => {
    let url = String(input);
    for (let hop = 0; ; hop++) {
      init.signal?.throwIfAborted();
      const { host, pathname, search } = new URL(url);
      const request: FakeRequest = { method: init.method ?? 'GET', url, host, path: pathname + search, headers: new Headers(init.headers),
        body: String(init.body ?? ''), redirect: init.redirect, credentials: init.credentials };
      this.requests.push(request);
      const script = this.scripts.get(`${request.method} ${request.path}`)?.shift();
      const response = await (script === undefined ? this.reply(request) : typeof script === 'function' ? script(request) : script);
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (location !== null) {
        if (init.redirect !== 'follow' || hop > 19) throw new TypeError('Failed to fetch');
        url = new URL(location, url).href;
        continue;
      }
      return Object.defineProperties(response, { url: { value: url }, redirected: { value: hop > 0 } });
    }
  }) as typeof fetch;

  identity(): McpIdentity {
    return { redirectUri: REDIRECT_URI, launch: async (url, interactive) => {
      const asked = new URL(url);
      this.launched.push({ url: asked, interactive });
      const parameter = (name: string) => asked.searchParams.get(name) ?? '';
      const code = `synthetic-code-${++this.serial}`;
      this.codes.set(code, { challenge: parameter('code_challenge'), clientId: parameter('client_id'), redirectUri: parameter('redirect_uri'),
        resource: parameter('resource'), scopes: parameter('scope').split(' ').filter(Boolean) });
      const back = new URL(parameter('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', parameter('state'));
      if (this.metadata?.authorization_response_iss_parameter_supported) back.searchParams.set('iss', ISSUER);
      const answer = await this.answer(back);
      if (answer === null) throw new Error('The user did not approve access.');
      return answer.href;
    } };
  }

  private async reply(request: FakeRequest): Promise<Response> {
    if (request.host === 'auth.example.com') return this.authorizationServer(request);
    if (request.host !== 'mcp.example.com') return new Response(null, { status: 404 });
    if (request.path === '/.well-known/oauth-protected-resource/mcp' && this.resource) return json(this.resource);
    return request.path === '/mcp' && request.method === 'POST' ? this.mcpServer(request) : new Response(null, { status: 404 });
  }

  private mcpServer(request: FakeRequest): Response {
    const message = JSON.parse(request.body) as { id?: number; method: string; params: { cursor?: string } };
    if (this.legacy && request.headers.has('mcp-method')) return new Response('unsupported', { status: 400 });
    const allowed = this.apiKey ? request.headers.get(this.apiKey.name) === this.apiKey.value
      : [...this.live.values()].some(({ access }) => request.headers.get('authorization') === `Bearer ${access}`);
    if (!allowed) return new Response(null, { status: 401, headers: this.apiKey ? {} : { 'www-authenticate': 'Bearer realm="mcp"' } });
    if (message.method === 'initialize') return Object.assign(json({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }));
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const start = Number(message.params.cursor ?? 0);
    const next = start + this.pageSize < this.tools.length ? { nextCursor: String(start + this.pageSize) } : {};
    return json({ jsonrpc: '2.0', id: message.id, result: { tools: this.tools.slice(start, start + this.pageSize), ...next } });
  }

  private async authorizationServer(request: FakeRequest): Promise<Response> {
    const form = new URLSearchParams(request.body);
    const field = (name: string) => form.get(name) ?? '';
    switch (`${request.method} ${request.path}`) {
      case 'GET /.well-known/oauth-authorization-server': return this.metadata ? json(this.metadata) : new Response(null, { status: 404 });
      case 'POST /register': return json({ client_id: `registered-${++this.serial}`, token_endpoint_auth_method: 'none' }, 201);
      case 'POST /revoke': {
        const session = this.live.get(field('token'));
        if (session?.clientId === field('client_id')) for (const token of [session.access, session.refresh]) if (token) this.live.delete(token);
        return new Response(null, { status: 200 });
      }
      case 'POST /token': return this.token(field);
      default: return new Response(null, { status: 404 });
    }
  }

  private async token(field: (name: string) => string): Promise<Response> {
    let scopes = this.scopes;
    if (field('grant_type') === 'authorization_code') {
      const code = this.codes.get(field('code'));
      this.codes.delete(field('code'));
      const challenge = encodeBase64Url(await sha256Digest(encodeUtf8(field('code_verifier'))));
      if (!code || code.challenge !== challenge || code.clientId !== field('client_id') || code.redirectUri !== field('redirect_uri')
        || code.resource !== field('resource')) return json({ error: 'invalid_grant' }, 400);
      scopes = code.scopes;
    } else {
      const session = this.live.get(field('refresh_token'));
      if (!session || session.clientId !== field('client_id')) return json({ error: 'invalid_grant' }, 400);
      this.live.delete(field('refresh_token'));
    }
    const [access, refresh] = [`synthetic-access-${++this.serial}`, `synthetic-refresh-${this.serial}`];
    this.startSession(field('client_id'), access, refresh);
    return json({ access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope: scopes.join(' '),
      ...(this.accountless ? {} : { id_token: jwt({ sub: this.subject, ...(this.email ? { email: this.email } : {}) }) }) });
  }
}
