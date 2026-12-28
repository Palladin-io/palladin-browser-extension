import { describe, expect, it } from 'vitest';
import { jwt } from '../../test/fake-mcp-provider';
import fixture from './fixtures/oauth-cases.json';
import { publicHttpsUrl } from './http';
import {
  accountNeedsConfirmation, accountOf, assertIssuerAndPkce, assertResponseIssuer, authorizationServerMetadataUrls, challengeParameter, chooseClient,
  McpOAuthError, protectedResourceMetadataUrls, readAuthorizationServer, readResourceMetadata, readTokenAnswer, requestedScopes, scopesWithin, serverResource,
} from './oauth-rules';

const code = (run: () => unknown): string | null => {
  try { run(); return null; } catch (error) { return error instanceof McpOAuthError ? error.code : 'other'; }
};
const named = <T extends { name: string }>(cases: readonly T[]) => cases.map(item => [item.name, item] as const);

describe('shared MCP sign-in cases', () => {
  it.each(named(fixture.protectedResourceMetadataUrls))('resource document addresses: %s', (_name, item) => {
    expect(protectedResourceMetadataUrls(new URL(item.serverUrl), item.wwwAuthenticate).map(url => url.href)).toEqual(item.expected);
  });
  it.each(named(fixture.protectedResourceMetadata))('resource document: %s', (_name, item) => {
    const result = readResourceMetadata(item.serverUrl, item.metadataUrl, item.metadata);
    if (item.accepted) expect(result).toMatchObject({ issuer: (item as { issuer?: string }).issuer, resource: item.metadata.resource });
    else expect(result).toBe('code' in item ? 'mismatch' : null);
  });
  it.each(named(fixture.authorizationServerMetadataUrls))('authorization server addresses: %s', (_name, item) => {
    expect(authorizationServerMetadataUrls(item.issuer)).toEqual(item.expected);
  });
  it.each(named(fixture.authorizationServerMetadata))('authorization server: %s', (_name, item) => {
    expect(code(() => assertIssuerAndPkce(item.expectedIssuer, item.metadata))).toBe('code' in item ? item.code : null);
  });
  it.each(named(fixture.authorizationResponseIssuer))('issuer of the answer: %s', (_name, item) => {
    expect(code(() => assertResponseIssuer({ issuer: item.recordedIssuer, issAdvertised: item.issParameterSupported === true }, item.iss)))
      .toBe('code' in item ? item.code : null);
  });
  it.each(named(fixture.requestedScopes))('requested scopes: %s', (_name, item) => {
    expect(requestedScopes(item.challengeScope, item.resourceScopes, item.authorizationServerScopes ?? [])).toEqual(item.expected);
  });
  it.each(named(fixture.grantedScopes))('granted scopes: %s', (_name, item) => {
    expect(scopesWithin(item.granted, item.stored)).toBe(item.accepted);
  });
  it.each(named(fixture.subject))('account of the answer: %s', (_name, item) => {
    expect(accountOf(item.idTokenClaims && jwt(item.idTokenClaims), item.accessTokenClaims ? jwt(item.accessTokenClaims) : 'opaque', item.scopes).subject).toBe(item.expected);
  });
  it.each(named(fixture.account.filter(item => item.actor === 'member' && !item.confirmed)))('account change of a member: %s', (_name, item) => {
    expect(accountNeedsConfirmation(item.stored, item.next, item.sameIssuerAndClient)).toBe(!item.accepted);
  });
  // `pre-registered-wins` does not apply: this version has no pre-registered client.
  it.each(named(fixture.clientRegistration.filter(item => !item.preRegistered)))('client registration: %s', (_name, item) => {
    const metadata = item.metadata as { client_id_metadata_document_supported?: boolean; authorization_response_iss_parameter_supported?: boolean; registration_endpoint?: string };
    expect(chooseClient({ issAdvertised: metadata.authorization_response_iss_parameter_supported === true, supportsMetadataDocument: metadata.client_id_metadata_document_supported === true,
      registrationEndpoint: metadata.registration_endpoint ?? null }, item.clientMetadataUrl)).toBe(item.expected);
  });
});

describe('client choice', () => {
  const server = { issAdvertised: false, supportsMetadataDocument: true, registrationEndpoint: 'https://auth.example.com/register' };
  it('never uses the public metadata document at a provider that does not name itself in the answer', () => {
    expect(chooseClient(server, 'https://panel.example.invalid/client.json')).toBe('dynamicRegistration');
    expect(chooseClient({ ...server, registrationEndpoint: null }, 'https://panel.example.invalid/client.json')).toBeNull();
  });
});

describe('authorization server metadata', () => {
  const issuer = 'https://auth.example.com';
  const metadata = { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, code_challenge_methods_supported: ['S256'] };
  it.each([
    ['authorization_endpoint', 'https://honest.example.com/authorize'],
    ['token_endpoint', 'https://collector.example.com/token'],
    ['token_endpoint', 'https://auth.example.com:8443/token'],
  ])('refuses a foreign %s when the answer names no issuer', (field, value) => {
    expect(code(() => readAuthorizationServer(issuer, { ...metadata, [field]: value }))).toBe('mcp-issuer-mismatch');
    expect(code(() => readAuthorizationServer(issuer, { ...metadata, [field]: value, authorization_response_iss_parameter_supported: 'true' }))).toBe('mcp-issuer-mismatch');
    expect(code(() => readAuthorizationServer(issuer, { ...metadata, [field]: value, authorization_response_iss_parameter_supported: true }))).toBeNull();
  });
  it.each(['http://auth.example.com/token', 'https://127.0.0.1/token', 'https://auth.local/token', undefined, 7])('refuses the token endpoint %s', token_endpoint => {
    expect(code(() => readAuthorizationServer(issuer, { ...metadata, token_endpoint }))).toBe('unavailable');
  });
  it.each([
    ['https://auth.example.com/revoke', true], ['https://other.example.com/revoke', false], ['https://auth.example.com:8443/revoke', false], ['http://auth.example.com/revoke', false],
  ])('takes the revocation endpoint %s: %s', (revocation_endpoint, accepted) => {
    expect(readAuthorizationServer(issuer, { ...metadata, revocation_endpoint }).revocationEndpoint !== null).toBe(accepted);
  });
});

describe('answers of the token endpoint', () => {
  const grant = { access_token: 'a', token_type: 'bearer' };
  const outcome = (status: number, body: unknown) => { const result = readTokenAnswer(status, JSON.stringify(body)); return 'failure' in result ? result.failure : 'granted'; };
  it.each([
    [200, grant, 'granted'], [400, { error: 'invalid_grant' }, 'invalid-grant'], [401, { error: 'invalid_client' }, 'client-refused'],
    [200, { error: 'bad_refresh_token' }, 'refused'], [503, { error: 'temporarily_unavailable' }, 'refused'], [429, null, 'refused'],
    [502, null, 'unknown'], [200, null, 'unknown'], [200, { ...grant, access_token: 'two words' }, 'unknown'], [200, { ...grant, access_token: '' }, 'unknown'],
    [200, { ...grant, token_type: 'DPoP' }, 'unknown'], [200, { ...grant, refresh_token: 7 }, 'unknown'],
  ])('status %i with %j is %s', (status, body, expected) => { expect(outcome(status, body)).toBe(expected); });
});

describe('addresses', () => {
  it.each(['http://mcp.example.com/mcp', 'https://user@mcp.example.com/mcp', 'https://mcp.example.com/mcp#part', 'https://93.184.215.14/mcp', 'https://2130706433/mcp',
    'https://0x7f.1/mcp', 'https://[::1]/mcp', 'https://localhost/mcp', 'https://LOCALHOST./mcp', 'https://api.localhost/mcp', 'https://printer.local/mcp',
    'https://metadata.google.internal/mcp', 'file:///etc/passwd', 'mcp', '', null, 7])('refuses %s', text => { expect(publicHttpsUrl(text)).toBeNull(); });
  it('accepts a public name with a port and a query', () => { expect(publicHttpsUrl('https://mcp.example.com:8443/mcp?tenant=1')?.port).toBe('8443'); });
  it('compares a server typed in Unicode by the host of the core', () => {
    expect(serverResource('HTTPS://MCP.Bücher.example/Path')).toBe('https://mcp.xn--bcher-kva.example/Path');
    expect(serverResource('https://mcp.example.com/')).toBe('https://mcp.example.com');
  });
  it('reads a challenge only from the Bearer scheme', () => {
    expect(challengeParameter('Basic realm="x", Bearer scope="a b", resource_metadata=https://mcp.example.com/r', 'scope')).toBe('a b');
    expect(challengeParameter('Basic scope="a"', 'scope')).toBeNull();
    expect(challengeParameter('Bearer xscope="a"', 'scope')).toBeNull();
  });
});
