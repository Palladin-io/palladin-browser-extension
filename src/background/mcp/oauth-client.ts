/** Finding the authorization server of an MCP server, signing in there, and renewing or ending that sign-in. Worker only. */
import { encodeBase64Url, encodeUtf8, randomBytes, sha256Digest, type McpTokenStateV1 } from '@palladin/crypto';
import { ByteAllowance, McpUpstreamError, parseObject, publicHttpsUrl, readText, sendUpstream } from './http';
import {
  assertResponseIssuer, authorizationServerMetadataUrls, challengeParameter, chooseClient, McpOAuthError, protectedResourceMetadataUrls,
  readAuthorizationServer, readResourceMetadata, readTokenAnswer, serverResource,
  type AuthorizationServer, type ResourceMetadata, type TokenGrant, type TokenOutcome,
} from './oauth-rules';

const METADATA_TIMEOUT_MS = 20_000;
const MAX_METADATA_BYTES = 262_144;
const TOKEN_TIMEOUT_MS = 20_000;
const MAX_TOKEN_BYTES = 65_536;
const REVOCATION_TIMEOUT_MS = 10_000;

/** `chrome.identity`, or null in a browser without it. */
export interface McpIdentity {
  redirectUri: string;
  launch(url: string, interactive: boolean): Promise<string | undefined>;
}

export interface McpOAuthDeps {
  fetch: typeof fetch;
  identity(): McpIdentity | null;
  /** Whether this extension may read answers of every origin; without it a sent token could be used up unseen. */
  hasAccess(origins: readonly string[]): Promise<boolean>;
  /** The metadata document of this deployment, from the backend; null where none is configured. */
  clientMetadataUrl(signal?: AbortSignal): Promise<string | null>;
  clientName: string;
  now(): number;
}

/** `challenge` is the answer to the request without credentials. */
export async function findSignIn(deps: Pick<McpOAuthDeps, 'fetch'>, serverUrl: string, challenge: string | null, signal?: AbortSignal): Promise<ResourceMetadata> {
  const url = publicHttpsUrl(serverUrl);
  if (!url) throw new McpUpstreamError('invalid-url');
  let mismatch = false;
  let onlyMissing = challengeParameter(challenge, 'resource_metadata') === null;
  for (const candidate of protectedResourceMetadataUrls(url, challenge)) {
    // One address that fails must not hide the others, but only a plain 404 proves that there is no document.
    const answer = await readMetadata(deps.fetch, candidate.href, signal).catch(() => ({ status: 0, redirected: false, document: null }));
    signal?.throwIfAborted();
    const document = answer.document && readResourceMetadata(serverUrl, candidate.href, answer.document);
    if (document && document !== 'mismatch') return document;
    if (document === 'mismatch') mismatch = true;
    if (answer.status !== 404 || answer.redirected) onlyMissing = false;
  }
  if (mismatch) throw new McpOAuthError('mcp-resource-mismatch');
  if (!onlyMissing) throw new McpOAuthError('unavailable');
  // A server without the document: only its own origin may then be the authorization server, and it must say so itself.
  const issuer = url.origin;
  const own = await readMetadata(deps.fetch, authorizationServerMetadataUrls(issuer)[0]!, signal);
  if (!own.document) throw new McpOAuthError('unavailable');
  if (own.document.issuer !== issuer) throw new McpOAuthError('mcp-issuer-mismatch');
  return { issuer, resource: serverResource(serverUrl), scopes: null };
}

export async function findAuthorizationServer(deps: Pick<McpOAuthDeps, 'fetch'>, issuer: string, signal?: AbortSignal): Promise<AuthorizationServer> {
  if (!publicHttpsUrl(issuer)) throw new McpOAuthError('unavailable');
  let failure: unknown = new McpOAuthError('unavailable');
  for (const url of authorizationServerMetadataUrls(issuer)) {
    const answer = await readMetadata(deps.fetch, url, signal).catch((error: unknown) => { failure = error; return null; });
    signal?.throwIfAborted();
    if (answer?.document) return readAuthorizationServer(issuer, answer.document);
  }
  throw failure;
}

async function readMetadata(fetcher: typeof fetch, url: string, signal?: AbortSignal): Promise<{ status: number; redirected: boolean; document: Record<string, unknown> | null }> {
  const response = await sendUpstream(fetcher, new URL(url), {
    headers: { Accept: 'application/json' }, credentialed: false, timeoutMs: METADATA_TIMEOUT_MS, ...(signal ? { signal } : {}),
  });
  const { status, redirected } = response;
  if (status !== 200) {
    void response.body?.cancel().catch(() => undefined);
    return { status, redirected, document: null };
  }
  return { status, redirected, document: parseObject(await readText(response, new ByteAllowance(MAX_METADATA_BYTES))) };
}

/** The origins one sign-in talks to; access to them is asked for together. */
export function signInOrigins(server: AuthorizationServer): string[] {
  return [...new Set([server.issuer, server.tokenEndpoint, server.registrationEndpoint, server.revocationEndpoint]
    .flatMap(url => url === null ? [] : [new URL(url).origin]))];
}

/** A provider answer with the code, and everything its exchange needs: nothing is looked up a second time. */
export interface PendingCode {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  resource: string;
  scopes: string[];
  server: AuthorizationServer;
}

export interface SignInTarget {
  issuer: string;
  resource: string;
  /** A new sign-in asks for what the provider offers now; a repeated one for exactly what the Entry stores. */
  scopes: string[] | ((offered: readonly string[]) => string[]);
}

/** Opens the provider's page. The result is one code for one client, or an error before any code or token was sent. */
export async function requestCode(
  deps: McpOAuthDeps, target: SignInTarget, options: { interactive: boolean; signal?: AbortSignal },
): Promise<PendingCode> {
  const { signal, interactive } = options;
  const identity = deps.identity();
  if (!identity) throw new McpOAuthError('unavailable');
  const server = await findAuthorizationServer(deps, target.issuer, signal);
  if (!await deps.hasAccess(signInOrigins(server))) throw new McpAccessError(signInOrigins(server));
  const choice = chooseClient(server, await configuredDocument(deps, signal));
  // A client registered a moment ago has no consent yet, so a sign-in without a page cannot succeed with one.
  if (!choice || (!interactive && choice !== 'clientMetadataDocument')) throw new McpOAuthError('unavailable');
  const clientId = choice === 'clientMetadataDocument' ? (await configuredDocument(deps, signal))!
    : await registerClient(deps, server, identity.redirectUri, signal);
  const scopes = typeof target.scopes === 'function' ? target.scopes(server.scopes) : target.scopes;
  const codeVerifier = encodeBase64Url(await randomBytes(32));
  const state = encodeBase64Url(await randomBytes(32));
  const url = new URL(server.authorizationEndpoint);
  for (const [name, value] of Object.entries({
    response_type: 'code', client_id: clientId, redirect_uri: identity.redirectUri, state, resource: target.resource,
    code_challenge: encodeBase64Url(await sha256Digest(encodeUtf8(codeVerifier))), code_challenge_method: 'S256',
    ...(scopes.length ? { scope: scopes.join(' ') } : {}), ...(interactive ? {} : { prompt: 'none' }),
  })) url.searchParams.set(name, value);
  signal?.throwIfAborted();
  const answer = await identity.launch(url.href, interactive).catch((error: unknown) => {
    // The browser tells a page it could not open from a window the member closed only by this text.
    throw new McpOAuthError(error instanceof Error && error.message.includes('could not be loaded') ? 'provider-error' : 'cancelled');
  });
  signal?.throwIfAborted();
  return { code: readCode(answer, identity.redirectUri, state, server), codeVerifier, redirectUri: identity.redirectUri, clientId, resource: target.resource, scopes, server };
}

/** The member has to allow requests to more origins first. */
export class McpAccessError extends Error {
  constructor(readonly origins: string[]) { super('access'); }
}

async function configuredDocument(deps: McpOAuthDeps, signal?: AbortSignal): Promise<string | null> {
  const url = publicHttpsUrl(await deps.clientMetadataUrl(signal));
  return url && url.pathname !== '/' ? url.href : null;
}

/** The answer is checked in this order: our address, our `state`, the issuer, and only then the result. */
function readCode(answer: string | undefined, redirectUri: string, state: string, server: AuthorizationServer): string {
  if (answer === undefined) throw new McpOAuthError('cancelled');
  let url: URL;
  try { url = new URL(answer); } catch { throw new McpOAuthError('provider-error'); }
  const one = (name: string): string | null => {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) throw new McpOAuthError('provider-error');
    return values[0] ?? null;
  };
  if (`${url.origin}${url.pathname}` !== redirectUri || one('state') !== state) throw new McpOAuthError('provider-error');
  assertResponseIssuer(server, one('iss'));
  const error = one('error');
  if (error !== null) throw new McpOAuthError(error === 'access_denied' ? 'access-denied' : 'provider-error');
  const code = one('code');
  if (!code) throw new McpOAuthError('provider-error');
  return code;
}

/** Each sign-in registers its own public client for exactly the address it uses. */
async function registerClient(deps: McpOAuthDeps, server: AuthorizationServer, redirectUri: string, signal?: AbortSignal): Promise<string> {
  const response = await sendUpstream(deps.fetch, new URL(server.registrationEndpoint!), {
    method: 'POST', credentialed: true, timeoutMs: TOKEN_TIMEOUT_MS, ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: deps.clientName, redirect_uris: [redirectUri], application_type: 'native', token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    }),
  });
  const client = parseObject(await readText(response, new ByteAllowance(MAX_TOKEN_BYTES)));
  const method = client?.token_endpoint_auth_method;
  const isPublic = method === 'none' || ((method === undefined || method === null) && !client?.client_secret);
  if (!response.ok || !isPublic || typeof client?.client_id !== 'string' || !/^[\x20-\x7e]{1,2048}$/.test(client.client_id)) throw new McpOAuthError('unavailable');
  return client.client_id;
}

export async function exchangeCode(deps: McpOAuthDeps, pending: PendingCode, signal?: AbortSignal): Promise<TokenGrant> {
  const outcome = await postToken(deps, pending.server.tokenEndpoint, {
    grant_type: 'authorization_code', code: pending.code, redirect_uri: pending.redirectUri, client_id: pending.clientId,
    code_verifier: pending.codeVerifier, resource: pending.resource,
  }, signal);
  if ('failure' in outcome) throw new McpOAuthError(outcome.failure === 'invalid-grant' ? 'invalid-grant' : 'provider-error');
  return outcome.grant;
}

/** Sends the refresh token once. A network error counts as `unknown`: a browser does not say whether the request left. */
export async function refreshTokens(deps: McpOAuthDeps, server: AuthorizationServer, state: McpTokenStateV1, resource: string, signal?: AbortSignal): Promise<TokenOutcome> {
  try {
    return await postToken(deps, server.tokenEndpoint, {
      grant_type: 'refresh_token', refresh_token: state.refreshToken!, client_id: state.clientId, resource,
      ...(state.clientSecret === null ? {} : { client_secret: state.clientSecret }),
    }, signal);
  } catch {
    return { failure: 'unknown' };
  }
}

async function postToken(deps: McpOAuthDeps, endpoint: string, form: Record<string, string>, signal?: AbortSignal): Promise<TokenOutcome> {
  if (!await deps.hasAccess([new URL(endpoint).origin])) return { failure: 'refused' };
  const response = await sendUpstream(deps.fetch, new URL(endpoint), {
    method: 'POST', credentialed: true, timeoutMs: TOKEN_TIMEOUT_MS, ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form).toString(),
  });
  return readTokenAnswer(response.status, await readText(response, new ByteAllowance(MAX_TOKEN_BYTES)));
}

/**
 * Ends a sign-in at the provider, in one attempt. False when it may still be active. True is no proof either:
 * a provider answers the same for a token it does not know.
 */
export async function revokeSignIn(
  deps: McpOAuthDeps, server: AuthorizationServer, state: Pick<McpTokenStateV1, 'clientId' | 'accessToken' | 'refreshToken'>,
): Promise<boolean> {
  if (!server.revocationEndpoint) return false;
  const [token, hint] = state.refreshToken ? [state.refreshToken, 'refresh_token'] : [state.accessToken, 'access_token'];
  try {
    if (!await deps.hasAccess([new URL(server.revocationEndpoint).origin])) return false;
    const response = await sendUpstream(deps.fetch, new URL(server.revocationEndpoint), {
      method: 'POST', credentialed: true, timeoutMs: REVOCATION_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: token!, token_type_hint: hint!, client_id: state.clientId }).toString(),
    });
    void response.body?.cancel().catch(() => undefined);
    return response.status === 200;
  } catch {
    return false;
  }
}

/** The one form of a moment in MCP documents: whole seconds in UTC. */
export const wholeSeconds = (milliseconds: number): string => new Date(Math.floor(milliseconds / 1000) * 1000).toISOString().replace('.000Z', 'Z');

export function tokenStateOf(
  grant: TokenGrant, sign: { issuer: string; serverOrigin: string; clientId: string; requested: string[]; subject: string | null; now: number },
): McpTokenStateV1 {
  const after = (seconds: number | null) => seconds === null ? null : wholeSeconds(sign.now + seconds * 1000);
  return {
    schema: 'palladin.mcp-token-state.v1', issuer: sign.issuer, serverOrigin: sign.serverOrigin, clientId: sign.clientId, clientSecret: null,
    accessToken: grant.accessToken, accessTokenExpiresAt: after(grant.expiresIn),
    refreshToken: grant.refreshToken, refreshTokenExpiresAt: after(grant.refreshExpiresIn),
    obtainedAt: wholeSeconds(sign.now), scopes: grant.scopes ?? sign.requested, subject: sign.subject,
  };
}

/** The state after a refresh; what the answer leaves out stays as it was. */
export function renewedTokenState(previous: McpTokenStateV1, grant: TokenGrant, now: number): McpTokenStateV1 {
  const after = (seconds: number | null) => seconds === null ? null : wholeSeconds(now + seconds * 1000);
  return {
    ...previous, accessToken: grant.accessToken, accessTokenExpiresAt: after(grant.expiresIn), obtainedAt: wholeSeconds(now),
    refreshToken: grant.refreshToken ?? previous.refreshToken,
    refreshTokenExpiresAt: after(grant.refreshExpiresIn) ?? (grant.refreshToken ? null : previous.refreshTokenExpiresAt),
  };
}
