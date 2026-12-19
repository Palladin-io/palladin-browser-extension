/** Adding an MCP server. One flow at a time, in worker memory only: a lock or a stopped worker ends it. */
import { currentVaultPlaintext, mcpServerOrigin, wipe, type McpAuth, type McpTokenStateV1 } from '@palladin/crypto';
import type { McpAddError, McpAddStep, McpAddView } from '../../shared/workspace/mcp-add';
import { isMcpHeaderName, keyAuth, readMcpSource, type McpHeader } from '../../shared/workspace/mcp-source';
import { hidesMcpQuery, shownMcpUrl } from '../../shared/workspace/mcp-url';
import { openCurrentMcpCatalog, openMcpPolicy, takeMcpServerMaterial, type McpServerMaterial, type McpServerResponse } from '../workspace/mcp-server';
import type { McpMemberSecret } from '../vault/protocol2/service';
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';
import { waitForAccess } from './access';
import { draftToolViews, readToolPages, type McpToolListing } from './catalog';
import type { McpConnections, PreviousSession } from './connections';
import { McpUpstreamError, publicHttpsUrl } from './http';
import { exchangeCode, findAuthorizationServer, findSignIn, McpAccessError, requestCode, revokeSignIn, signInOrigins, tokenStateOf, wholeSeconds } from './oauth-client';
import { accountOf, challengeParameter, chooseClient, McpOAuthError, requestedScopes, type AuthorizationServer, type ResourceMetadata } from './oauth-rules';
import { detachedOAuth, oauthFor, type McpPlatform } from './platform';
import { updateMcpServer } from './server-update';
import { listUpstreamTools, probeUpstream } from './tools-list';
import { mcpServerPath, newKeySecret, newServerSecret, sealFirstObjects, sealNextCatalog, type McpServerConfig, type McpVaults } from './vault';

const DEFAULT_KEY_HEADER = 'Authorization';
const OFFER_LIFETIME_MS = 2 * 60_000;

interface FlowSignIn { document: ResourceMetadata; challengeScope: string | null; offered: string[]; origins: string[] }
interface FlowConnection { tokens: McpTokenStateV1; accountLabel: string | null; server: AuthorizationServer }
interface FlowKey { headerName: string; prefix: string; source: { kind: 'new'; value: string } | { kind: 'existing'; entryId: string } }
/** The stored server an edit continues, at the revision the member saw. */
export interface McpEditTarget {
  vaultId: string; entryId: string; revision: string; name: string; description: string; icon?: string | null | undefined; color?: string | null | undefined;
  /** Where the sign-in that this edit replaces can be ended. */
  previousIssuer?: string;
}
interface Flow {
  id: string;
  step: McpAddStep;
  busy: McpAddView['busy'];
  error: McpAddError | null;
  errorAgentId: string | null;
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
  sealed: { body: object; entryId: string } | null;
  /** An edit whose answer was lost: the stored server is checked against it before anything is sealed again. */
  pendingEdit: { revision: string; secret: McpMemberSecret; previous: PreviousSession | null } | null;
  saved: McpAddView['saved'];
  editing: McpEditTarget | null;
  attempt: AbortController | null;
  work: Promise<void>;
  /** When an offer of the web panel is dropped, if the member does not take it. */
  offeredUntil: number | null;
}
type FlowServer = Pick<Flow, 'url' | 'serverUrl' | 'host' | 'vaultId' | 'editing' | 'name' | 'headers' | 'headerOptions' | 'key' | 'keyHint'>;
type Change = Partial<Pick<Flow, 'step' | 'error' | 'signIn' | 'connection' | 'key' | 'listing' | 'headerOptions' | 'saved'>>;

export interface McpAddDeps {
  platform: McpPlatform;
  vaults: McpVaults;
  data: { sharedCopyVaults(): Promise<readonly { id: string; isDefault: boolean }[]>; refreshAfterWrite(): Promise<unknown> };
  /** Runs work that outlives the command which started it; a lock or a server change aborts it. */
  run(work: (operation: WorkspaceOperation) => Promise<void>): Promise<void>;
  saved(): void;
  connections: Pick<McpConnections, 'connect' | 'takeSession' | 'endSession'>;
  randomUUID(): string;
}

export interface McpKeyInput { headerName: string; existingEntryId?: string | undefined; value?: string | undefined }
export interface McpSaveInput { name: string; keyLabel: string; icon?: string | undefined; color?: string | undefined }

export class McpAddFlow {
  private flow: Flow | null = null;
  /** Raised by a lock, so a start that was still looking up its Vault creates nothing afterwards. */
  private generation = 0;
  constructor(private readonly deps: McpAddDeps) {}

  view(): McpAddView | null {
    const { flow } = this;
    if (flow?.offeredUntil && this.deps.platform.clock.now() >= flow.offeredUntil) this.discard(flow.id);
    if (!flow || this.flow !== flow) return null;
    const { id, step, busy, error, errorAgentId, host, name, vaultId, signIn, connection, key, keyHint, headerOptions, listing, saved, editing } = flow;
    return {
      flowId: id, errorAgentId, editing: editing && { name: editing.name, ...(editing.icon ? { icon: editing.icon } : {}), ...(editing.color ? { color: editing.color } : {}) },
      previousSignInOrigins: editing?.previousIssuer ? [new URL(editing.previousIssuer).origin] : [], step, busy, error, host, name, vaultId, headerOptions, saved,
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
      address: shownMcpUrl(flow.serverUrl), extraHeaderNames: extraHeaders(flow).map(header => header.name),
      tools: listing && draftToolViews(listing.draft), skippedToolCount: listing?.draft.skippedToolCount ?? 0,
    };
  }

  /** The first server of the text. A recognised key header wins over a sign-in; otherwise the server is asked. */
  async start(source: string): Promise<void> {
    const server = readMcpSource(source, text => publicHttpsUrl(text)?.hostname ?? null).servers[0];
    const url = publicHttpsUrl(server?.url);
    if (!server || !url) throw new WorkspaceError('invalid');
    // Before anything else is awaited: the popup asks for this access in the same click.
    const absent = await this.deps.platform.access.contains([url.origin]) ? [] : [url.origin];
    const vaultId = await this.defaultVaultId();
    if (!vaultId) {
      // No flow will give it back, so the access this click asked for goes now.
      await this.deps.platform.access.remove(absent).catch(() => undefined);
      throw new WorkspaceError('invalid');
    }
    const { auth, keyHeaderCandidates } = server;
    this.begin({
      url, serverUrl: server.url, host: server.host, vaultId, editing: null,
      name: server.name?.trim().slice(0, 256) || serverName(server.host), headers: server.extraHeaders,
      headerOptions: keyHeaderCandidates.length ? keyHeaderCandidates : null,
      key: auth?.secret ? { headerName: auth.headerName, prefix: auth.prefix, source: { kind: 'new', value: auth.secret } } : null,
      keyHint: auth ?? { headerName: DEFAULT_KEY_HEADER, prefix: '' },
    }, auth !== null || keyHeaderCandidates.length > 0, absent);
  }

  /**
   * An address from the web panel. It waits here, uncontacted, until the member continues. A page message never
   * replaces what the member is doing.
   */
  async offer({ url: text, name }: { url: string; name: string }): Promise<boolean> {
    const url = publicHttpsUrl(text);
    const vaultId = url && await this.defaultVaultId();
    if (!url || !vaultId || (this.view() && !this.flow?.offeredUntil)) return false;
    this.newFlow({ url, serverUrl: text, host: url.hostname, vaultId, editing: null, name: name.trim().normalize('NFC') || serverName(url.hostname), headers: [],
      headerOptions: null, key: null, keyHint: { headerName: DEFAULT_KEY_HEADER, prefix: '' } });
    Object.assign(this.flow!, { step: 'offered', offeredUntil: this.deps.platform.clock.now() + OFFER_LIFETIME_MS });
    return true;
  }

  acceptOffer(flowId: string): void {
    const flow = this.current(flowId);
    if (!flow.offeredUntil) throw new WorkspaceError('invalid');
    flow.offeredUntil = null;
    this.contact(flow, false);
  }

  private async defaultVaultId(): Promise<string | undefined> {
    const { generation } = this;
    const vaults = await this.deps.data.sharedCopyVaults();
    if (generation !== this.generation) return undefined;
    return (vaults.find(vault => vault.isDefault) ?? vaults[0])?.id;
  }

  /** A new address or sign-in for a stored server. The Entry changes only when the member saves the last step. */
  async startEdit(editing: McpEditTarget, { url: text, headers, method }: { url: string; headers: McpHeader[]; method: 'oauth' | 'header' }): Promise<void> {
    const url = publicHttpsUrl(text);
    if (!url || hidesMcpQuery(text)) throw new WorkspaceError('invalid');
    this.begin({ url, serverUrl: text, host: url.hostname, vaultId: editing.vaultId, editing, name: editing.name, headers, headerOptions: null, key: null,
      keyHint: { headerName: DEFAULT_KEY_HEADER, prefix: '' } }, method === 'header');
  }

  /** `absent`: access this flow asked for, given back with it even when granted before the flow existed. */
  private begin(server: FlowServer, usesKey: boolean, absent: readonly string[] = []): void {
    const flow = this.newFlow(server);
    for (const origin of absent) flow.grantedOrigins.add(origin);
    this.contact(flow, usesKey);
  }

  private newFlow(server: FlowServer): Flow {
    if (this.flow) this.discard(this.flow.id);
    return this.flow = {
      ...server, id: this.deps.randomUUID(), step: 'detecting', busy: null, error: null, errorAgentId: null, signIn: null, connection: null, listing: null,
      grantedOrigins: new Set(), sealed: null, pendingEdit: null, saved: null, attempt: null, work: Promise.resolve(), offeredUntil: null,
    };
  }

  private contact(flow: Flow, usesKey: boolean): void {
    this.attempt(flow, 'detecting', null, async (operation, signal) => {
      await this.allow(flow, [flow.url.origin], signal);
      return usesKey ? { step: 'apikey' } : this.detect(flow, operation, signal);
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
      if (signal.aborted) { await this.revoke(connection); signal.throwIfAborted(); }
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
    if (flow.connection) void this.revoke(flow.connection);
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
      const entryId = flow.editing ? await this.update(flow, flow.editing, operation, input) : await this.create(flow, operation, input);
      await this.deps.data.refreshAfterWrite().catch(() => undefined);
      this.deps.saved();
      return { saved: { vaultId: flow.vaultId, entryId }, connection: null, key: null, listing: null };
    }, error => {
      flow.error = flow.editing ? editFailure(error) : 'save-failed';
      flow.errorAgentId = error instanceof WorkspaceError ? error.agentId ?? null : null;
    });
  }

  private async create(flow: Flow, operation: WorkspaceOperation, input: McpSaveInput): Promise<string> {
    const path = `/api/vaults/${flow.vaultId}/mcp-servers`;
    // A later change of the name or icon waits: only the request whose outcome is unknown may be sent again.
    flow.sealed ??= await this.seal(flow, operation, input);
    const { body, entryId } = flow.sealed;
    try {
      await operation.request(path, 'POST', body);
      return entryId;
    } catch (error) {
      // A refusal is final, so the next try starts from a new Entry id. Any other failure may hide a stored server.
      if (isRefusal(error)) flow.sealed = null;
      throw error;
    }
  }

  /**
   * The Entry changes first and drops the old tokens; only then are the new ones stored. What fails after that
   * leaves a server that needs a new sign-in or a catalog update, which its details show.
   */
  private async update(flow: Flow, editing: McpEditTarget, operation: WorkspaceOperation, { name, keyLabel, icon, color }: McpSaveInput): Promise<string> {
    const target = { vaultId: flow.vaultId, entryId: editing.entryId };
    const { connection } = flow;
    const { connections } = this.deps;
    const { material, previous } = await this.deps.vaults.open(flow.vaultId, operation, async vault => {
      const scope = vault.scope(editing.entryId);
      const pending = flow.pendingEdit;
      if (pending) {
        const stored = await vault.readServer(editing.entryId);
        if (stored.detail.currentRevision === pending.revision && sameMemberSecret(stored.secret, pending.secret)) {
          return { previous: pending.previous, material: takeMcpServerMaterial(stored.secret, scope) };
        }
        flow.pendingEdit = null;
      }
      const current = await vault.readShownServer(editing.entryId, editing.revision);
      const previous = await connections.takeSession(target, current.secret, scope, operation);
      const newKey = flow.key?.source.kind === 'new' ? { entryId: await vault.newEntryId(), label: keyLabel, value: flow.key.source.value } : undefined;
      let sealed: McpMemberSecret | null = null;
      try {
        const secret = await updateMcpServer(vault, operation, current, {
          name, description: editing.description, icon: icon ?? editing.icon, color: color ?? editing.color, resetConnection: true,
          config: configOf(flow, newKey?.entryId ?? null), ...(newKey ? { newKey } : {}),
        }, secret => { sealed = secret; });
        return { previous, material: takeMcpServerMaterial(secret, scope) };
      } catch (error) {
        // The server may hold this revision now, with the old tokens already dropped.
        if (sealed && !isRefusal(error)) flow.pendingEdit = { revision: (BigInt(editing.revision) + 1n).toString(), secret: sealed, previous };
        throw error;
      }
    });
    flow.pendingEdit = null;
    // From here on the tokens belong to a stored server.
    flow.sealed = { body: {}, entryId: editing.entryId };
    await this.publishTools(flow, target, material, operation).catch(() => undefined);
    if (connection) await connections.connect(target, material, operation, connection).catch(() => undefined);
    else material.release();
    if (previous) await connections.endSession(target, previous);
    operation.assertCurrent();
    return editing.entryId;
  }

  /** The member has just seen these tools. Where changes need an approval, the Agent runtime proposes them instead. */
  private async publishTools(flow: Flow, { vaultId, entryId }: { vaultId: string; entryId: string }, material: McpServerMaterial, operation: WorkspaceOperation): Promise<void> {
    const path = mcpServerPath(vaultId, entryId);
    const sealed = await operation.request(path, 'GET') as McpServerResponse;
    const policy = openMcpPolicy(material, sealed);
    if (!sealed.autoApproveToolChanges || !policy.autoApproveToolChanges) return;
    const stored = openCurrentMcpCatalog(material, sealed, policy);
    if (!stored) return;
    const { draft, listed } = flow.listing!;
    const next = sealNextCatalog(material, stored, sealed.catalogRevision, draft, listed, wholeSeconds(this.deps.platform.clock.now()));
    if (next.catalogRef === stored.catalogRef) return;
    await operation.request(`${path}/catalog`, 'PUT', { expectedCatalogRevision: sealed.catalogRevision, ...next });
  }

  private seal(flow: Flow, operation: WorkspaceOperation, { name, keyLabel, icon, color }: McpSaveInput): Promise<{ body: object; entryId: string }> {
    const { connection, key, listing } = flow;
    return this.deps.vaults.open(flow.vaultId, operation, async vault => {
      const entryId = await vault.newEntryId();
      const newKey = key?.source.kind === 'new' ? { entryId: await vault.newEntryId(), secret: newKeySecret(keyLabel, key.source.value) } : null;
      const config = configOf(flow, newKey?.entryId ?? null);
      const { auth } = config;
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

  /** Also on lock: forgets the draft, revokes tokens nobody will use and gives back access that was asked for in vain. */
  discard(flowId?: string): void {
    if (flowId === undefined) this.generation += 1;
    const { flow } = this;
    if (!flow || (flowId !== undefined && flow.id !== flowId)) return;
    flow.attempt?.abort();
    this.flow = null;
    // A save that has started may already have stored the server with these tokens.
    if (!flow.sealed) void this.giveBack(flow);
  }

  /** Revoking needs the access, so that goes last, and after a step that may still bring tokens. */
  private async giveBack(flow: Flow): Promise<void> {
    if (flow.connection) await this.revoke(flow.connection);
    await flow.work;
    await this.deps.platform.access.remove([...flow.grantedOrigins]);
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
    Object.assign(flow, { step, busy, error: null, errorAgentId: null, attempt });
    const isCurrent = () => this.flow === flow && flow.attempt === attempt;
    flow.work = this.deps.run(async operation => {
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

  private revoke({ server, tokens }: FlowConnection): Promise<boolean> {
    return revokeSignIn(detachedOAuth(this.deps.platform), server, tokens);
  }
}

function configOf(flow: Flow, newKeyEntryId: string | null): McpServerConfig {
  const { connection, key, signIn, serverUrl: url, host } = flow;
  const auth: McpAuth = connection
    ? { kind: 'oauth', issuer: connection.tokens.issuer, resource: signIn!.document.resource, scopes: connection.tokens.scopes, preRegisteredClient: null,
      subject: connection.tokens.subject, accountLabel: connection.accountLabel }
    : { kind: 'header', headerName: key!.headerName, prefix: key!.prefix, keyEntryId: newKeyEntryId ?? (key!.source as { entryId: string }).entryId };
  return { url, host, auth, extraHeaders: extraHeaders(flow) };
}

const editFailure = (error: unknown): McpAddError => {
  const code = error instanceof WorkspaceError ? error.code : null;
  return code === 'recipient-changed' ? 'recipient-changed' : code === 'older-data' ? 'older-data' : code === 'conflict' ? 'changed-meanwhile' : code === 'forbidden' ? 'forbidden' : 'save-failed';
};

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

/** A clear answer that nothing was stored; any other failure may hide a stored request. */
function isRefusal(error: unknown): boolean {
  return error instanceof WorkspaceError && error.httpStatus !== undefined && error.httpStatus < 500 && error.httpStatus !== 429;
}

function sameMemberSecret(left: McpMemberSecret, right: McpMemberSecret): boolean {
  const [a, b] = [left, right].map(value => currentVaultPlaintext.encodeMemberSecret(value));
  try {
    return a!.length === b!.length && a!.every((byte, index) => byte === b![index]);
  } finally {
    wipe(a!);
    wipe(b!);
  }
}
