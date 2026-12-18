/** The sign-in rules for MCP servers as pure functions, so the shared cases check exactly what the worker runs. */
import { mcpResourceMatches, mcpServerOrigin } from '@palladin/crypto';
import { parseObject, publicHttpsUrl } from './http';

/** `unavailable`: the server offers no sign-in this client may use. The others name a rule the answers break. */
export type McpOAuthCode =
  | 'unavailable' | 'mcp-resource-mismatch' | 'mcp-issuer-mismatch' | 'mcp-pkce-unsupported' | 'mcp-scope-exceeded'
  | 'cancelled' | 'access-denied' | 'invalid-grant' | 'provider-error';

export class McpOAuthError extends Error {
  constructor(readonly code: McpOAuthCode) {
    super(code);
    this.name = 'McpOAuthError';
  }
}

const RESOURCE_PATH = '/.well-known/oauth-protected-resource';
const TOKEN = /^[\x21-\x7e]+$/;

const strings = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : null;

/** One parameter of the Bearer challenge, quoted or not. */
export function challengeParameter(challenge: string | null, name: string): string | null {
  const bearer = /(?:^|,)\s*Bearer(?:\s+|$)(.*)$/is.exec(challenge ?? '')?.[1];
  if (!bearer) return null;
  const match = new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s",]+))`, 'i').exec(bearer);
  return match ? match[1]?.replace(/\\(.)/g, '$1') ?? match[2]! : null;
}

/** Where to look for the resource document, in order. */
export function protectedResourceMetadataUrls(serverUrl: URL, challenge: string | null): URL[] {
  const path = serverUrl.pathname === '/' ? '' : serverUrl.pathname;
  const named = publicHttpsUrl(challengeParameter(challenge, 'resource_metadata'));
  const urls = [...(named ? [named] : []), new URL(`${RESOURCE_PATH}${path}`, serverUrl.origin), new URL(RESOURCE_PATH, serverUrl.origin)];
  return urls.filter((url, index) => urls.findIndex(other => other.href === url.href) === index);
}

/** Lower-cases the scheme and host only, and drops the slash of an empty path: both name the same document address. */
function comparableResource(resource: string): string {
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)(.*)$/is.exec(resource);
  return match ? match[1]!.toLowerCase() + (match[2] === '/' ? '' : match[2]!) : resource;
}

/** `server.url` with the host the core derived, so an address typed in Unicode matches its ASCII form. */
export function serverResource(serverUrl: string): string {
  const host = new URL(mcpServerOrigin(serverUrl)).hostname;
  return comparableResource(serverUrl.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/is, (_all, scheme: string, authority: string) => {
    const port = /:\d*$/.exec(authority)?.[0] ?? '';
    return `${scheme.toLowerCase()}${host}${port}`;
  }));
}

export interface ResourceMetadata {
  issuer: string;
  /** The exact string of the document: `auth.resource` and the `resource` parameter. */
  resource: string;
  scopes: string[] | null;
}

/** Null for a document about something else; only the root document of the server may name the bare origin. */
export function readResourceMetadata(serverUrl: string, metadataUrl: string, metadata: unknown): ResourceMetadata | 'mismatch' | null {
  const document = metadata as Record<string, unknown> | null;
  if (typeof document?.resource !== 'string') return null;
  const origin = mcpServerOrigin(serverUrl);
  const allowed = [serverResource(serverUrl), ...(new URL(metadataUrl).href === `${origin}${RESOURCE_PATH}` ? [origin] : [])];
  // The same rule every reader of a saved server applies, so nothing is stored that a client would refuse later.
  if (!allowed.includes(comparableResource(document.resource)) || !mcpResourceMatches({ url: serverUrl, host: new URL(origin).hostname }, document.resource)) return 'mismatch';
  const issuer = strings(document.authorization_servers)?.[0];
  return publicHttpsUrl(issuer) ? { issuer: issuer!, resource: document.resource, scopes: strings(document.scopes_supported) } : null;
}

export function authorizationServerMetadataUrls(issuer: string): string[] {
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/+$/, '');
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    ...(path ? [`${origin}${path}/.well-known/openid-configuration`] : []),
  ];
}

export interface AuthorizationServer {
  issuer: string;
  /** Whether the answer must name its issuer, which is what stops a mix-up of two providers. */
  issAdvertised: boolean;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  /** Only at the origin of the issuer; nobody else may receive a token. */
  revocationEndpoint: string | null;
  supportsMetadataDocument: boolean;
  scopes: string[];
}

export function assertIssuerAndPkce(expectedIssuer: string, metadata: Record<string, unknown>): void {
  if (metadata.issuer !== expectedIssuer) throw new McpOAuthError('mcp-issuer-mismatch');
  if (!strings(metadata.code_challenge_methods_supported)?.includes('S256')) throw new McpOAuthError('mcp-pkce-unsupported');
}

export function readAuthorizationServer(expectedIssuer: string, metadata: Record<string, unknown>): AuthorizationServer {
  assertIssuerAndPkce(expectedIssuer, metadata);
  const issuerOrigin = new URL(expectedIssuer).origin;
  const authorization = publicHttpsUrl(metadata.authorization_endpoint);
  const token = publicHttpsUrl(metadata.token_endpoint);
  if (!authorization || !token) throw new McpOAuthError('unavailable');
  const issAdvertised = metadata.authorization_response_iss_parameter_supported === true;
  // Without `iss` a hostile provider could send the member to an honest one and collect the code itself.
  if (!issAdvertised && (authorization.origin !== issuerOrigin || token.origin !== issuerOrigin)) throw new McpOAuthError('mcp-issuer-mismatch');
  const revocation = publicHttpsUrl(metadata.revocation_endpoint);
  return {
    issuer: expectedIssuer, issAdvertised,
    authorizationEndpoint: authorization.href, tokenEndpoint: token.href,
    registrationEndpoint: publicHttpsUrl(metadata.registration_endpoint)?.href ?? null,
    revocationEndpoint: revocation?.origin === issuerOrigin ? revocation.href : null,
    supportsMetadataDocument: metadata.client_id_metadata_document_supported === true,
    scopes: strings(metadata.scopes_supported) ?? [],
  };
}

/**
 * The public identifier of the metadata document is the same for everyone, so a provider that remembers the
 * consent for it must also say in its answer who it is. Otherwise each sign-in registers its own client.
 */
export function chooseClient(
  server: Pick<AuthorizationServer, 'issAdvertised' | 'supportsMetadataDocument' | 'registrationEndpoint'>, clientMetadataUrl: string | null,
): 'clientMetadataDocument' | 'dynamicRegistration' | null {
  if (clientMetadataUrl && server.supportsMetadataDocument && server.issAdvertised) return 'clientMetadataDocument';
  return server.registrationEndpoint ? 'dynamicRegistration' : null;
}

export function assertResponseIssuer(server: Pick<AuthorizationServer, 'issuer' | 'issAdvertised'>, iss: string | null): void {
  if (iss === null ? server.issAdvertised : iss !== server.issuer) throw new McpOAuthError('mcp-issuer-mismatch');
}

const sortedUnique = (scopes: readonly string[]): string[] => [...new Set(scopes)].sort();

export function requestedScopes(challengeScope: string | null, resourceScopes: readonly string[] | null, serverScopes: readonly string[]): string[] {
  const wanted = challengeScope?.split(/\s+/).filter(Boolean) ?? resourceScopes ?? [];
  return sortedUnique([...wanted, ...['offline_access', 'openid'].filter(scope => serverScopes.includes(scope))]);
}

export const scopesWithin = (granted: readonly string[], stored: readonly string[]): boolean => granted.every(scope => stored.includes(scope));

function claims(token: unknown): Record<string, unknown> | null {
  const payload = typeof token === 'string' && token.split('.').length === 3 ? token.split('.')[1]! : null;
  if (!payload) return null;
  try {
    const bytes = Uint8Array.from(atob(payload.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0));
    return parseObject(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

const boundedText = (value: unknown): string | null => {
  const text = typeof value === 'string' ? value.normalize('NFC') : '';
  return text.length > 0 && text.length <= 256 ? text : null;
};

/** Who signed in. The tokens must come directly from the token endpoint; nothing else vouches for the claims. */
export function accountOf(idToken: unknown, accessToken: string, scopes: readonly string[]): { subject: string | null; label: string | null } {
  const identity = scopes.includes('openid') ? claims(idToken) : null;
  const subject = boundedText(identity?.sub) ?? boundedText(claims(accessToken)?.sub);
  return { subject, label: boundedText(identity?.email) ?? boundedText(identity?.preferred_username) ?? boundedText(identity?.name) };
}

/** Whether a member may keep the new sign-in at once, or has to confirm that the account changes. */
export function accountNeedsConfirmation(stored: string | null, next: string | null, sameIssuerAndClient: boolean): boolean {
  if (stored === null) return false;
  return next === null ? !sameIssuerAndClient : next !== stored;
}

export interface TokenGrant {
  accessToken: string;
  expiresIn: number | null;
  /** Null when the previous one stays valid. */
  refreshToken: string | null;
  refreshExpiresIn: number | null;
  scopes: string[] | null;
  idToken: unknown;
}

/** `refused`: the token was not used. `unknown`: it may have been, so it must not simply be sent again. */
export type TokenOutcome = { grant: TokenGrant } | { failure: 'invalid-grant' | 'client-refused' | 'refused' | 'unknown' };

export function readTokenAnswer(status: number, text: string): TokenOutcome {
  const body = parseObject(text) ?? {};
  // Some providers report an OAuth error with status 200.
  if (typeof body.error === 'string') return { failure: body.error === 'invalid_grant' ? 'invalid-grant'
    : body.error === 'invalid_client' || body.error === 'unauthorized_client' ? 'client-refused' : 'refused' };
  if (status >= 300 && status < 500) return { failure: 'refused' };
  const token = (value: unknown): string | null => typeof value === 'string' && TOKEN.test(value) ? value : null;
  const seconds = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const accessToken = token(body.access_token);
  const refreshToken = token(body.refresh_token);
  // A new refresh token that cannot be read must not be taken for "keep the old one".
  if (status < 200 || status >= 300 || !accessToken || String(body.token_type).toLowerCase() !== 'bearer'
    || (body.refresh_token !== undefined && body.refresh_token !== null && !refreshToken)) return { failure: 'unknown' };
  return { grant: {
    accessToken, refreshToken, expiresIn: seconds(body.expires_in), refreshExpiresIn: seconds(body.refresh_token_expires_in), idToken: body.id_token,
    scopes: typeof body.scope === 'string' ? sortedUnique(body.scope.split(/\s+/).filter(Boolean)) : null,
  } };
}
