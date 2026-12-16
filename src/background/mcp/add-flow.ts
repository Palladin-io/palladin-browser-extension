/** Adding an MCP server. One flow at a time, in worker memory only: a lock or a stopped worker ends it. */
import { mcpServerOrigin, type McpAuth, type McpTokenStateV1 } from '@palladin/crypto';
import type { McpAddError, McpAddStep, McpAddView } from '../../shared/workspace/mcp-add';
import { isMcpHeaderName, keyAuth, readMcpSource, type McpHeader } from '../../shared/workspace/mcp-source';
import { takeMcpServerMaterial } from '../workspace/mcp-server';
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';
import { waitForAccess } from './access';
import { draftToolViews, readToolPages, type McpToolListing } from './catalog';
import { McpUpstreamError, publicHttpsUrl } from './http';
import { exchangeCode, findAuthorizationServer, findSignIn, McpAccessError, requestCode, revokeSignIn, signInOrigins, tokenStateOf, type McpOAuthDeps } from './oauth-client';
import { accountOf, challengeParameter, chooseClient, McpOAuthError, requestedScopes, type AuthorizationServer, type ResourceMetadata } from './oauth-rules';
import { oauthFor, type McpPlatform } from './platform';
import { listUpstreamTools, probeUpstream } from './tools-list';
import { newKeySecret, newServerSecret, sealFirstObjects, type McpServerConfig, type McpVaults } from './vault';

const DEFAULT_KEY_HEADER = 'Authorization';

interface FlowSignIn { document: ResourceMetadata; challengeScope: string | null; offered: string[]; origins: string[] }
interface FlowConnection { tokens: McpTokenStateV1; accountLabel: string | null; server: AuthorizationServer }
interface FlowKey { headerName: string; prefix: string; source: { kind: 'new'; value: string } | { kind: 'existing'; entryId: string } }
interface Flow {
  id: string;
  step: McpAddStep;
  busy: McpAddView['busy'];
  error: McpAddError | null;
  url: URL;
  serverUrl: string;
  host: string;
  name: string;
  vaultId: string;
  headers: McpHeader[];
  headerOptions: string[] | null;
  signIn: FlowSignIn | null;
  connection: FlowConnection | null;
  key: FlowKey | null;
  /** The header of a pasted placeholder: its name and scheme are known, its value is not. */
  keyHint: { headerName: string; prefix: string };
  listing: McpToolListing | null;
  /** Access granted during this flow; given back when it ends without a server. */
  grantedOrigins: Set<string>;
  /** The exact request of a save with an unknown outcome: only an identical one can be repeated safely. */
  sealed: { input: string; body: object; entryId: string } | null;
  saved: McpAddView['saved'];
  attempt: AbortController | null;
}
type Change = Partial<Pick<Flow, 'step' | 'error' | 'signIn' | 'connection' | 'key' | 'listing' | 'headerOptions' | 'saved'>>;

export interface McpAddDeps {
  platform: McpPlatform;
  vaults: McpVaults;
  data: { sharedCopyVaults(): Promise<readonly { id: string; isDefault: boolean }[]>; refreshAfterWrite(): Promise<unknown> };
  /** Runs work that outlives the command which started it; a lock or a server change aborts it. */
  run(work: (operation: WorkspaceOperation) => Promise<void>): Promise<void>;
  saved(): void;
  randomUUID(): string;
}

export interface McpKeyInput { headerName: string; existingEntryId?: string | undefined; value?: string | undefined }
export interface McpSaveInput { name: string; keyLabel: string; icon?: string | undefined; color?: string | undefined }

export class McpAddFlow {
  private flow: Flow | null = null;
  constructor(private readonly deps: McpAddDeps) {}

  /** Forgets keys, tokens and the draft. */
  clear(): void {
    this.flow?.attempt?.abort();
    this.flow = null;
  }

  view(): McpAddView | null {
    const { flow } = this;
    if (!flow) return null;
    const { id, step, busy, error, host, name, vaultId, signIn, connection, key, keyHint, headerOptions, listing, saved } = flow;
    return {
      flowId: id, step, busy, error, host, name, vaultId, headerOptions, saved,
      signIn: signIn && {
        authorizationServer: new URL(signIn.document.issuer).host, origins: signIn.origins,
        scopes: scopesOf(signIn)(signIn.offered), available: this.deps.platform.identity() !== null,
      },
      connection: connection && {
        account: connection.accountLabel ?? connection.tokens.subject, scopes: connection.tokens.scopes,
        expiresAt: connection.tokens.accessTokenExpiresAt, automaticRefresh: connection.tokens.refreshToken !== null,
      },
      headerName: key?.headerName ?? (headerOptions ? '' : keyHint.headerName),
      hasKey: key?.source.kind === 'new',
      extraHeaderNames: extraHeaders(flow).map(header => header.name),
      tools: listing && draftToolViews(listing.draft), skippedToolCount: listing?.draft.skippedToolCount ?? 0,
    };
  }

  /** The first server of the text. A recognised key header wins over a sign-in; otherwise the server is asked. */
  async start(source: string): Promise<void> {
    const server = readMcpSource(source, text => publicHttpsUrl(text)?.hostname ?? null).servers[0];
    const url = publicHttpsUrl(server?.url);
    if (!server || !url) throw new WorkspaceError('invalid');
    const vaults = await this.deps.data.sharedCopyVaults();
    const vaultId = (vaults.find(vault => vault.isDefault) ?? vaults[0])?.id;
    if (!vaultId) throw new WorkspaceError('invalid');
    this.discard();
    const { auth, keyHeaderCandidates } = server;
    const flow: Flow = this.flow = {
      id: this.deps.randomUUID(), step: 'detecting', busy: null, error: null, url, serverUrl: server.url, host: server.host, vaultId,
      name: server.name?.trim().slice(0, 256) || serverName(server.host), headers: server.extraHeaders,
      headerOptions: keyHeaderCandidates.length ? keyHeaderCandidates : null, signIn: null, connection: null, listing: null,
      key: auth?.secret ? { headerName: auth.headerName, prefix: auth.prefix, source: { kind: 'new', value: auth.secret } } : null,
      keyHint: auth ?? { headerName: DEFAULT_KEY_HEADER, prefix: '' }, grantedOrigins: new Set(), sealed: null, saved: null, attempt: null,
    };
    this.attempt(flow, 'detecting', null, async (operation, signal) => {
      await this.allow(flow, [url.origin], signal);
      return auth || flow.headerOptions ? { step: 'apikey' } : this.detect(flow, operation, signal);
    }, error => {
      // Nothing is known about the server, so there is nothing to go on with; the view stays to show the reason.
      flow.error = error instanceof WorkspaceError && error.code === 'access-needed' ? 'access-needed'
        : error instanceof WorkspaceError && error.code === 'auth-not-required' ? 'auth-not-required' : 'detect-failed';
    });
  }

  private async detect(flow: Flow, operation: WorkspaceOperation, signal: AbortSignal): Promise<Change> {
    const { fetch } = this.deps.platform;
    const { status, challenge } = await probeUpstream(fetch, flow.url, signal);
    if (status >= 200 && status < 300) throw new WorkspaceError('auth-not-required');
    if (status === 404 || status >= 500 || (status >= 300 && status < 400)) throw new McpUpstreamError('not-found');
    // Headers that no rule recognises matter only now, when the server offers no sign-in.
    const withKey: Change = { step: 'apikey', headerOptions: flow.headers.length ? flow.headers.map(header => header.name) : null };
    try {
      const document = await findSignIn({ fetch }, flow.serverUrl, challenge, signal);
      const signIn: FlowSignIn = { document, challengeScope: challengeParameter(challenge, 'scope'), offered: [], origins: [new URL(document.issuer).origin] };
      // Without access to the provider its metadata may be unreadable; the sign-in then reads them after the member's click.
      const server = await findAuthorizationServer({ fetch }, document.issuer, signal).catch(error => { if (error instanceof McpOAuthError) throw error; return null; });
      if (server) {
        Object.assign(signIn, { offered: server.scopes, origins: signInOrigins(server) });
        if (!chooseClient(server, await oauthFor(this.deps.platform, operation).clientMetadataUrl(signal))) return withKey;
      }
      return { step: 'signin', signIn };
    } catch (error) {
      if (!(error instanceof McpOAuthError)) throw error;
      return error.code === 'unavailable' ? withKey : { ...withKey, error: 'sign-in-unsupported' };
    }
  }

  signIn(flowId: string): void {
    const flow = this.current(flowId);
    const { signIn } = flow;
    if (!signIn || !['signin', 'waiting', 'denied'].includes(flow.step)) throw new WorkspaceError('invalid');
    this.attempt(flow, 'waiting', null, async (operation, signal) => {
      await this.allow(flow, signIn.origins, signal);
      const oauth = oauthFor(this.deps.platform, operation);
      const { issuer, resource } = signIn.document;
      const pending = await requestCode(oauth, { issuer, resource, scopes: scopesOf(signIn) }, { interactive: true, signal });
      // Not aborted with the attempt: tokens nobody will use have to be known to be revoked.
      const grant = await exchangeCode(oauth, pending);
      const account = accountOf(grant.idToken, grant.accessToken, grant.scopes ?? pending.scopes);
      const connection: FlowConnection = { accountLabel: account.label, server: pending.server, tokens: tokenStateOf(grant, {
        issuer, serverOrigin: mcpServerOrigin(flow.serverUrl), clientId: pending.clientId, requested: pending.scopes, subject: account.subject, now: oauth.now() }) };
      if (signal.aborted) { this.revoke(oauth, connection); signal.throwIfAborted(); }
      return { step: 'connected', connection, listing: null, key: null };
    }, error => {
      flow.step = error instanceof McpOAuthError && error.code === 'access-denied' ? 'denied' : 'signin';
      if (error instanceof McpAccessError) { signIn.origins = error.origins; flow.error = 'access-needed'; }
      else if (error instanceof WorkspaceError && error.code === 'access-needed') flow.error = 'access-needed';
      else if (!(error instanceof McpOAuthError)) flow.error = 'connect-failed';
      else if (error.code !== 'cancelled' && error.code !== 'access-denied') flow.error = error.code.startsWith('mcp-') ? 'sign-in-unsupported' : 'connect-failed';
    });
  }

  cancelSignIn(flowId: string): void {
    const flow = this.current(flowId);
    if (flow.step !== 'waiting') return;
    flow.attempt?.abort();
    Object.assign(flow, { step: 'signin', attempt: null, error: null });
  }

  useApiKey(flowId: string): void {
    const flow = this.current(flowId);
    if (!flow.signIn || flow.busy) throw new WorkspaceError('invalid');
    flow.attempt?.abort();
    if (flow.connection) this.revoke(this.detached(), flow.connection);
    Object.assign(flow, { step: 'apikey', attempt: null, error: null, connection: null, listing: null,
      headerOptions: flow.headers.length ? flow.headers.map(header => header.name) : null });
  }

  /** Lists the tools with the key. Nothing is saved, and a refused key can be replaced. */
  testKey(flowId: string, input: McpKeyInput): void {
    const flow = this.current(flowId);
    if (flow.busy || !['apikey', 'apikey-ok', 'apikey-failed'].includes(flow.step) || !isMcpHeaderName(input.headerName)) throw new WorkspaceError('invalid');
    flow.key = keyFrom(flow, input);
    this.attempt(flow, 'apikey', 'test', async (operation, signal) => {
      return { step: 'apikey-ok', listing: readToolPages(await listUpstreamTools(this.deps.platform.fetch, flow.url, await this.credential(flow, operation), signal)) };
    }, error => { Object.assign(flow, { step: 'apikey-failed', error: isTooLarge(error) ? 'tools-too-many' : null }); });
  }

  showTools(flowId: string): void {
    const flow = this.current(flowId);
    if (flow.busy || (flow.step !== 'connected' && flow.step !== 'apikey-ok')) throw new WorkspaceError('invalid');
    if (flow.listing) { Object.assign(flow, { step: 'tools', error: null }); return; }
    this.attempt(flow, flow.step, 'tools', async (operation, signal) => ({
      step: 'tools', listing: readToolPages(await listUpstreamTools(this.deps.platform.fetch, flow.url, await this.credential(flow, operation), signal)),
    }), error => { flow.error = isTooLarge(error) ? 'tools-too-many' : 'tools-failed'; });
  }

  save(flowId: string, input: McpSaveInput): void {
    const flow = this.current(flowId);
    if (flow.busy || flow.step !== 'tools') throw new WorkspaceError('invalid');
    this.attempt(flow, 'tools', 'save', async operation => {
      const entryId = await this.create(flow, operation, input);
      await this.deps.data.refreshAfterWrite().catch(() => undefined);
      this.deps.saved();
      return { saved: { vaultId: flow.vaultId, entryId }, connection: null, key: null, listing: null };
    }, () => { flow.error = 'save-failed'; });
  }

  private async create(flow: Flow, operation: WorkspaceOperation, input: McpSaveInput): Promise<string> {
    const path = `/api/vaults/${flow.vaultId}/mcp-servers`;
    const same = JSON.stringify(input);
    if (flow.sealed?.input !== same) flow.sealed = { input: same, ...await this.seal(flow, operation, input) };
    const { body, entryId } = flow.sealed!;
    try {
      await operation.request(path, 'POST', body);
      return entryId;
    } catch (error) {
      // A refusal is final, so the next try starts from a new Entry id. Any other failure may hide a stored server.
      if (error instanceof WorkspaceError && error.httpStatus && error.httpStatus < 500 && error.httpStatus !== 429) flow.sealed = null;
      throw error;
    }
  }

  private seal(flow: Flow, operation: WorkspaceOperation, { name, keyLabel, icon, color }: McpSaveInput): Promise<{ body: object; entryId: string }> {
    const { connection, key, listing, signIn } = flow;
    return this.deps.vaults.open(flow.vaultId, operation, async vault => {
      const entryId = await vault.newEntryId();
      const newKey = key?.source.kind === 'new' ? { entryId: await vault.newEntryId(), secret: newKeySecret(keyLabel, key.source.value) } : null;
      const auth: McpAuth = connection
        ? { kind: 'oauth', issuer: connection.tokens.issuer, resource: signIn!.document.resource, scopes: connection.tokens.scopes, preRegisteredClient: null,
          subject: connection.tokens.subject, accountLabel: connection.accountLabel }
        : { kind: 'header', headerName: key!.headerName, prefix: key!.prefix, keyEntryId: newKey?.entryId ?? (key!.source as { entryId: string }).entryId };
      const config: McpServerConfig = { url: flow.serverUrl, host: flow.host, auth, extraHeaders: extraHeaders(flow) };
      const secret = newServerSecret(name, config, (await vault.chooseIcon(icon, flow.host)).icon, color ?? null);
      const material = takeMcpServerMaterial(secret, vault.scope(entryId));
      try {
        return { entryId, body: {
          entry: await vault.sealNew(entryId, secret),
          ...(newKey ? { keyEntry: await vault.sealNew(newKey.entryId, newKey.secret) } : auth.kind === 'header' ? { keyEntryId: auth.keyEntryId } : {}),
          ...sealFirstObjects(material, listing!.draft, connection?.tokens ?? null),
        } };
      } finally {
        material.release();
      }
    });
  }

  discard(flowId?: string): void {
    const { flow } = this;
    if (!flow || (flowId !== undefined && flow.id !== flowId)) return;
    // A save that has started may already have stored the server with these tokens.
    if (flow.connection && !flow.sealed) this.revoke(this.detached(), flow.connection);
    if (!flow.sealed) void this.deps.platform.access.remove([...flow.grantedOrigins]);
    this.clear();
  }

  private current(flowId: string): Flow {
    if (this.flow?.id !== flowId) throw new WorkspaceError('conflict');
    return this.flow;
  }

  /** Runs one step. A newer step, a cancellation, a lock or another flow makes its result void. */
  private attempt(
    flow: Flow, step: McpAddStep, busy: McpAddView['busy'], work: (operation: WorkspaceOperation, signal: AbortSignal) => Promise<Change>, failed: (error: unknown) => void,
  ): void {
    flow.attempt?.abort();
    const attempt = new AbortController();
    Object.assign(flow, { step, busy, error: null, attempt });
    const isCurrent = () => this.flow === flow && flow.attempt === attempt;
    void this.deps.run(async operation => {
      const change = await work(operation, AbortSignal.any([operation.signal, attempt.signal]));
      operation.assertCurrent();
      if (isCurrent()) Object.assign(flow, change);
    }).catch((error: unknown) => { if (isCurrent()) failed(error); })
      .finally(() => { if (isCurrent()) Object.assign(flow, { busy: null, attempt: null }); });
  }

  private async allow(flow: Flow, origins: readonly string[], signal: AbortSignal): Promise<void> {
    for (const origin of await waitForAccess(this.deps.platform.access, origins, signal)) flow.grantedOrigins.add(origin);
  }

  private async credential(flow: Flow, operation: WorkspaceOperation): Promise<Record<string, string>> {
    const extra = Object.fromEntries(extraHeaders(flow).map(({ name, value }) => [name, value]));
    if (flow.connection) return { ...extra, Authorization: `Bearer ${flow.connection.tokens.accessToken}` };
    const key = flow.key!;
    const { source } = key;
    const value = source.kind === 'new' ? source.value
      : await this.deps.vaults.open(flow.vaultId, operation, async vault => (await vault.readKey(source.entryId)).secret.content.value);
    // The stored key may already name its scheme.
    if (/^(Bearer|Basic) /i.test(value)) key.prefix = '';
    return { ...extra, [key.headerName]: key.prefix + value };
  }

  /** Revoking needs no Palladin session, only access to the provider. */
  private detached(): McpOAuthDeps {
    const { fetch, clientName, clock, access } = this.deps.platform;
    return { fetch, clientName, now: () => clock.now(), identity: () => null, hasAccess: origins => access.contains(origins), clientMetadataUrl: async () => null };
  }

  private revoke(oauth: McpOAuthDeps, { server, tokens }: FlowConnection): void {
    void revokeSignIn(oauth, server, tokens);
  }
}

const isTooLarge = (error: unknown): boolean => error instanceof McpUpstreamError && error.code === 'too-large';

const scopesOf = ({ document, challengeScope }: FlowSignIn) => (offered: readonly string[]): string[] => requestedScopes(challengeScope, document.scopes, offered);

/** Every pasted header except the one that carries the credential. */
function extraHeaders({ headers, key }: Flow): McpHeader[] {
  const carrier = (key?.headerName ?? DEFAULT_KEY_HEADER).toLowerCase();
  return headers.filter(header => header.name.toLowerCase() !== carrier);
}

/** Without a typed value the pasted one applies. A bare `Authorization` value is a bearer token. */
function keyFrom(flow: Flow, { headerName, existingEntryId, value }: McpKeyInput): FlowKey {
  const hint = flow.keyHint.headerName.toLowerCase() === headerName.toLowerCase() ? flow.keyHint.prefix : '';
  const scheme = hint || (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
  if (existingEntryId) return { headerName, prefix: scheme, source: { kind: 'existing', entryId: existingEntryId } };
  if (value) {
    const { key } = flow;
    if (key?.source.kind === 'new' && key.source.value === value && key.headerName === headerName) return key;
    const { prefix, secret } = keyAuth({ name: headerName, value: value.trim() });
    if (!secret) throw new WorkspaceError('invalid');
    return { headerName, prefix: prefix || scheme, source: { kind: 'new', value: secret } };
  }
  const pasted = flow.headers.find(header => header.name === headerName);
  if (pasted) {
    const { prefix, secret } = keyAuth(pasted);
    if (secret) return { headerName, prefix, source: { kind: 'new', value: secret } };
  }
  if (flow.key?.source.kind !== 'new') throw new WorkspaceError('invalid');
  return { ...flow.key, headerName };
}

/** `mcp.linear.app` → `Linear`. Only a suggestion. */
function serverName(host: string): string {
  const labels = host.split('.');
  const name = labels.length > 2 && ['mcp', 'api', 'www'].includes(labels[0]!) ? labels[1]! : labels.at(-2) ?? host;
  return name.charAt(0).toUpperCase() + name.slice(1);
}
