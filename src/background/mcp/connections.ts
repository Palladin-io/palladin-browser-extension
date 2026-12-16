/** Signing in to a stored MCP server again. Tokens wait here only until they are sealed, refused or the Vault locks. */
import { mcpServerOrigin, type McpAuth, type McpTokenStateV1 } from '@palladin/crypto';
import type { McpConnectionState, McpReconnectError, McpReconnectView } from '../../shared/workspace/mcp';
import { hasVaultManagePermission } from '../capture/permissions';
import type { McpMemberSecret } from '../vault/protocol2/service';
import { takeMcpServerMaterial, type McpServerMaterial } from '../workspace/mcp-server';
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';
import { waitForAccess } from './access';
import { exchangeCode, McpAccessError, requestCode, revokeSignIn, tokenStateOf, type McpOAuthDeps, type PendingCode } from './oauth-client';
import { accountNeedsConfirmation, accountOf, McpOAuthError, scopesWithin, type AuthorizationServer } from './oauth-rules';
import { detachedOAuth, oauthFor, type McpPlatform } from './platform';
import { updateMcpServer } from './server-update';
import { readTokenState, storeTokenState, takeLease, type McpLease } from './token-state';
import { mcpServerPath, type McpVaults } from './vault';

/** Longer, and the code the provider just issued may expire. */
const LEASE_WAIT_MS = 60_000;

export interface McpTarget { vaultId: string; entryId: string }
type OAuth = Extract<McpAuth, { kind: 'oauth' }>;
interface NewSignIn { tokens: McpTokenStateV1; accountLabel: string | null; server: AuthorizationServer; previousSessionMayRemain: boolean }
interface Attempt {
  view: McpReconnectView;
  origins: string[] | null;
  /** Set while the browser asks the member for access; aborting it is a refusal. */
  asking: AbortController | null;
  waiting: { signIn: NewSignIn; auth: OAuth; url: string } | null;
}

export interface McpConnectionsDeps {
  platform: McpPlatform;
  vaults: McpVaults;
  data: { refreshAfterWrite(): Promise<unknown> };
  accessToken(): Promise<string | null>;
  run(work: (operation: WorkspaceOperation) => Promise<void>): Promise<void>;
  changed(): void;
}

export class McpConnections {
  private readonly attempts = new Map<string, Attempt>();
  /**
   * Servers whose stored sign-in is known to be dead, by the state revision that held it. A member client has no
   * way to report it; the backend learns it from an Agent or from the next sign-in.
   */
  private readonly broken = new Map<string, string | null>();

  constructor(private readonly deps: McpConnectionsDeps) {}

  clear(): void {
    this.attempts.clear();
    this.broken.clear();
  }

  view(target: McpTarget): McpReconnectView | null { return this.attempts.get(keyOf(target))?.view ?? null; }

  /** The hosts the next click asks for; null in a browser that opens no sign-in window. */
  originsFor(target: McpTarget, issuer: string): string[] | null {
    if (!this.deps.platform.identity()) return null;
    return this.attempts.get(keyOf(target))?.origins ?? [new URL(issuer).origin];
  }

  /** The list names no revision, so a mark stays there until the details show a newer sign-in. */
  stateOf(target: McpTarget, server: { connectionState: McpConnectionState; stateRevision?: string | null }): McpConnectionState {
    const key = keyOf(target);
    if (server.stateRevision !== undefined && this.broken.get(key) !== server.stateRevision) this.broken.delete(key);
    return this.broken.has(key) ? 'reconnectRequired' : server.connectionState;
  }

  markBroken(target: McpTarget, stateRevision: string | null): void {
    this.broken.set(keyOf(target), stateRevision);
    this.deps.changed();
  }

  start(target: McpTarget): void {
    const key = keyOf(target);
    const known = this.attempts.get(key);
    if (known?.view.phase === 'running' || known?.waiting) return;
    const attempt: Attempt = { view: { phase: 'running' }, origins: known?.origins ?? null, asking: null, waiting: null };
    this.attempts.set(key, attempt);
    this.settle(target, attempt, operation => this.signIn(target, operation, attempt));
  }

  /** The member accepts the other account: the Entry changes first, because it names the account every client checks. */
  confirm(target: McpTarget): void {
    const attempt = this.attempts.get(keyOf(target));
    const waiting = attempt?.waiting;
    if (!attempt || !waiting) throw new WorkspaceError('conflict');
    Object.assign(attempt, { waiting: null, view: { phase: 'running' } });
    const { signIn, auth, url } = waiting;
    this.settle(target, attempt, async operation => {
      const material = await this.deps.vaults.open(target.vaultId, operation, async vault => {
        const current = await vault.readServer(target.entryId);
        assertSameServer(current.secret, auth, url);
        const { server, extraHeaders } = current.secret.content;
        const secret = await updateMcpServer(vault, operation, current, { resetConnection: true,
          config: { ...server, extraHeaders, auth: { ...auth, subject: signIn.tokens.subject, accountLabel: signIn.accountLabel } } });
        return takeMcpServerMaterial(secret, vault.scope(target.entryId));
      }).catch((error: unknown) => { this.refuse(signIn); throw error; });
      await this.connect(target, material, operation, signIn);
      return signIn.previousSessionMayRemain;
    });
  }

  /** Removes a notice, or refuses the other account. The old session has ended, so the server then needs a new sign-in. */
  dismiss(target: McpTarget): void {
    const attempt = this.attempts.get(keyOf(target));
    if (attempt?.view.phase === 'running') { attempt.asking?.abort(); return; }
    if (attempt?.waiting) this.refuse(attempt.waiting.signIn);
    this.attempts.delete(keyOf(target));
  }

  /** One attempt without a page, for a provider that still remembers the member. It never asks and never changes the account. */
  async signInSilently(target: McpTarget, operation: WorkspaceOperation): Promise<void> {
    const key = keyOf(target);
    if (this.attempts.has(key)) return;
    const attempt: Attempt = { view: { phase: 'running' }, origins: null, asking: null, waiting: null };
    this.attempts.set(key, attempt);
    try {
      const mayRemain = await this.signIn(target, operation, attempt, false);
      if (mayRemain) attempt.view = { phase: 'connected', previousSessionMayRemain: true };
    } finally {
      if (this.attempts.get(key) === attempt && attempt.view.phase === 'running') this.attempts.delete(key);
      this.deps.changed();
    }
  }

  /** Stores the tokens of a new sign-in and frees `material`. */
  async connect(target: McpTarget, material: McpServerMaterial, operation: WorkspaceOperation, signIn: Pick<NewSignIn, 'server' | 'tokens'>, held?: McpLease): Promise<void> {
    const path = mcpServerPath(target.vaultId, target.entryId);
    const { clock } = this.deps.platform;
    try {
      const lease = held ?? await takeLease(clock, operation, path, { purpose: 'reconnect', waitMs: LEASE_WAIT_MS });
      await storeTokenState(clock, operation, path, 'reconnection', material, lease, signIn.tokens);
      this.broken.delete(keyOf(target));
    } catch (error) {
      // Only a clear refusal: after any other failure these may be the stored tokens.
      if (error instanceof WorkspaceError && error.httpStatus && error.httpStatus >= 400 && error.httpStatus < 500) this.refuse(signIn);
      throw error;
    } finally {
      material.release();
    }
  }

  private settle(target: McpTarget, attempt: Attempt, work: (operation: WorkspaceOperation) => Promise<boolean | null>): void {
    const isCurrent = () => this.attempts.get(keyOf(target)) === attempt;
    void this.deps.run(async operation => {
      const previousSessionMayRemain = await work(operation);
      // Null: the member has to decide first.
      if (previousSessionMayRemain === null) return;
      await this.deps.data.refreshAfterWrite().catch(() => undefined);
      if (isCurrent()) Object.assign(attempt, { origins: null, view: { phase: 'connected', previousSessionMayRemain } });
    }).catch((error: unknown) => {
      if (!isCurrent()) return;
      if (error instanceof McpAccessError) attempt.origins = error.origins;
      const reason = failureOf(error);
      if (reason === null) this.attempts.delete(keyOf(target));
      else attempt.view = { phase: 'failed', error: reason };
    }).finally(() => this.deps.changed());
  }

  /**
   * The order matters: the code first, because nothing is lost without it; then the lease, which returns the newest
   * tokens and stops everyone else from renewing them; then the end of the old session; and only then the new one.
   */
  private async signIn(target: McpTarget, operation: WorkspaceOperation, attempt: Attempt, interactive = true): Promise<boolean | null> {
    const { platform, vaults } = this.deps;
    const { signal } = operation;
    const { url, auth } = await vaults.open(target.vaultId, operation, async vault => {
      const { content } = (await vault.readServer(target.entryId)).secret;
      return { url: content.server.url, auth: content.auth };
    });
    if (auth.kind !== 'oauth') throw new WorkspaceError('invalid');
    const oauth = oauthFor(platform, operation);
    if (interactive) {
      attempt.asking = new AbortController();
      await waitForAccess(platform.access, attempt.origins ?? [new URL(auth.issuer).origin], AbortSignal.any([signal, attempt.asking.signal]));
      attempt.asking = null;
    }
    const pending = await requestCode(oauth, { issuer: auth.issuer, resource: auth.resource, scopes: auth.scopes }, { interactive, signal });

    const path = mcpServerPath(target.vaultId, target.entryId);
    const lease = await takeLease(platform.clock, operation, path, { purpose: 'reconnect', waitMs: LEASE_WAIT_MS });
    // Read again: the member may have edited the server, or a client rotated its keys, while the window was open.
    const material = await vaults.open(target.vaultId, operation, async vault => {
      const { secret } = await vault.readServer(target.entryId);
      assertSameServer(secret, auth, url);
      return takeMcpServerMaterial(secret, vault.scope(target.entryId));
    });
    let signIn: NewSignIn;
    try {
      signIn = await this.replaceSession(target, oauth, pending, { material, lease, auth, url });
      if (signal.aborted) { this.refuse(signIn); throw new WorkspaceError('locked'); }
      const previous = readTokenState(material, lease);
      if (accountNeedsConfirmation(auth.subject, signIn.tokens.subject, previous?.clientId === pending.clientId)) {
        // A member who may not change the Entry cannot accept another account either.
        if (!interactive || !hasVaultManagePermission(await this.deps.accessToken())) {
          this.refuse(signIn);
          throw new WorkspaceError('account-mismatch');
        }
        attempt.waiting = { signIn, auth, url };
        attempt.view = { phase: 'account-mismatch', currentAccount: auth.accountLabel ?? auth.subject, newAccount: signIn.accountLabel ?? signIn.tokens.subject };
        material.release();
        return null;
      }
    } catch (error) {
      material.release();
      throw error;
    }
    await this.connect(target, material, operation, signIn, lease);
    return signIn.previousSessionMayRemain;
  }

  /** Ends the old session and takes the new tokens. Nobody can renew the old one afterwards, also when this fails. */
  private async replaceSession(
    target: McpTarget, oauth: McpOAuthDeps, pending: PendingCode, { material, lease, auth, url }: { material: McpServerMaterial; lease: McpLease; auth: OAuth; url: string },
  ): Promise<NewSignIn> {
    const previous = readTokenState(material, lease);
    const revoked = previous !== null && await revokeSignIn(oauth, pending.server, previous);
    if (revoked) this.broken.set(keyOf(target), lease.stateRevision);
    // Not aborted by a lock: tokens nobody will use have to be known to be revoked.
    const grant = await exchangeCode(oauth, pending);
    const account = accountOf(grant.idToken, grant.accessToken, grant.scopes ?? pending.scopes);
    const signIn: NewSignIn = {
      server: pending.server, accountLabel: account.label, previousSessionMayRemain: lease.tokenState !== null && !revoked,
      tokens: tokenStateOf(grant, { issuer: auth.issuer, serverOrigin: mcpServerOrigin(url), clientId: pending.clientId, requested: pending.scopes, subject: account.subject, now: oauth.now() }),
    };
    if (!scopesWithin(signIn.tokens.scopes, auth.scopes)) {
      this.refuse(signIn);
      throw new McpOAuthError('mcp-scope-exceeded');
    }
    return signIn;
  }

  private refuse({ server, tokens }: Pick<NewSignIn, 'server' | 'tokens'>): void {
    void revokeSignIn(detachedOAuth(this.deps.platform), server, tokens);
  }
}

const keyOf = ({ vaultId, entryId }: McpTarget): string => `${vaultId}:${entryId}`;

function assertSameServer({ content }: McpMemberSecret, auth: OAuth, url: string): void {
  const current = content.auth;
  if (current.kind !== 'oauth' || current.issuer !== auth.issuer || current.resource !== auth.resource || current.subject !== auth.subject
    || content.server.url !== url) throw new WorkspaceError('conflict');
}

/** Null for a window the member closed: they know, and nothing has changed. */
function failureOf(error: unknown): McpReconnectError | null {
  if (error instanceof McpAccessError) return 'access-needed';
  if (error instanceof McpOAuthError) {
    if (error.code === 'cancelled') return null;
    return error.code === 'access-denied' ? 'denied' : error.code.startsWith('mcp-') ? 'sign-in-unsupported' : 'failed';
  }
  if (error instanceof WorkspaceError && (error.code === 'access-needed' || error.code === 'account-mismatch')) return error.code;
  return 'failed';
}
