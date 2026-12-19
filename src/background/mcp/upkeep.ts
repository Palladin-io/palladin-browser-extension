/** What an unlocked member does for MCP servers without being asked, once per unlock. Every failure is left for the next unlock. */
import { generateMcpKeys, sealMcpTokenState, type McpTokenStateV1 } from '@palladin/crypto';
import type { McpConnectionState } from '../../shared/workspace/mcp';
import { hasGrantManagePermission, hasVaultManagePermission } from '../capture/permissions';
import type { McpMemberSecret, Protocol2VaultDataService } from '../vault/protocol2/service';
import { openMcpPolicy, sealNextMcpPolicy, takeMcpServerMaterial, type McpServerMaterial, type McpServerResponse } from '../workspace/mcp-server';
import type { WorkspaceOperation } from '../workspace/service';
import type { McpConnections, McpTarget } from './connections';
import { findAuthorizationServer, refreshTokens, renewedTokenState, signInOrigins } from './oauth-client';
import { oauthFor, type McpPlatform } from './platform';
import { nextStateRevision, readTokenState, storeTokenState, takeLease } from './token-state';
import { assertSuccessor, mcpServerPath, type McpVaults } from './vault';

const MAX_START_DELAY_MS = 60_000;
const DEFAULT_RENEWAL_AGE_MS = 7 * 24 * 60 * 60_000;
const JITTER = 0.1;
const RETRY_AFTER_UNKNOWN_MS = 30_000;
const LEASE_WAIT_MS = 60_000;

export interface McpServerListItem extends McpTarget {
  keyEntryId: string | null;
  connectionState: McpConnectionState;
  connectionReason: string | null;
  stateKeyRotationRequired: boolean;
}

export async function listMcpServers(operation: WorkspaceOperation): Promise<McpServerListItem[]> {
  const servers: McpServerListItem[] = [];
  for (let after = ''; ;) {
    const { items, hasMore } = await operation.request(`/api/mcp-servers${after}`, 'GET') as { items: McpServerListItem[]; hasMore: boolean };
    servers.push(...items);
    const last = items.at(-1);
    if (!hasMore || !last) return servers;
    after = `?afterVaultId=${last.vaultId}&afterEntryId=${last.entryId}`;
  }
}

export interface McpUpkeepDeps {
  platform: McpPlatform;
  vaults: McpVaults;
  connections: McpConnections;
  data: Pick<Protocol2VaultDataService, 'refreshAfterWrite' | 'endedMcpGrants' | 'forgetEndedMcpGrants'>;
  accessToken(): Promise<string | null>;
  changed(): void;
  /** 0 to 1. */
  random(): number;
}

export class McpUpkeep {
  constructor(private readonly deps: McpUpkeepDeps) {}

  /** The delay spreads clients that unlock together; the lease and the revisions decide between the ones that still meet. */
  async run(operation: WorkspaceOperation): Promise<void> {
    const { platform: { clock }, connections, random } = this.deps;
    await clock.sleep(random() * MAX_START_DELAY_MS, operation.signal);
    // Work without a click signs only what the fresh local copy confirms.
    await this.deps.data.refreshAfterWrite();
    const token = await this.deps.accessToken();
    if (!hasVaultManagePermission(token)) return;
    const mayRotate = hasGrantManagePermission(token);
    for (const server of await listMcpServers(operation)) {
      const ended = server.stateKeyRotationRequired ? [] : await this.deps.data.endedMcpGrants(server.vaultId, server.entryId);
      if ((server.stateKeyRotationRequired || ended.length > 0) && mayRotate) await this.attempt(operation, () => this.rotateStateKey(server, operation));
      if (server.keyEntryId !== null) continue;
      if (server.connectionState !== 'reconnectRequired') await this.attempt(operation, () => this.keepAlive(server, operation));
      // After any other reason a member has to sign in: renewed tokens could not be stored.
      else if (server.connectionReason === 'invalidGrant') await this.attempt(operation, () => connections.recover(server, operation));
    }
  }

  private async attempt(operation: WorkspaceOperation, work: () => Promise<void>): Promise<void> {
    await work().catch(() => undefined);
    operation.assertCurrent();
  }

  /**
   * A former Agent still knows the state and policy keys. New ones, with a fresh package for everybody who keeps
   * access, are stored in one request; another client that was faster makes this one fail without effect.
   */
  async rotateStateKey(target: McpTarget, operation: WorkspaceOperation): Promise<void> {
    const { vaults, platform: { clock }, data, changed } = this.deps;
    const path = mcpServerPath(target.vaultId, target.entryId);
    // Read before sealing; a grant revoked meanwhile stays recorded for the next rotation.
    const ended = await data.endedMcpGrants(target.vaultId, target.entryId);
    await vaults.open(target.vaultId, operation, async vault => {
      const current = await vault.readServer(target.entryId);
      const sealed = await operation.request(path, 'GET') as McpServerResponse;
      const { stateKey, policyKey } = generateMcpKeys();
      const secret: McpMemberSecret = { ...current.secret, content: { ...current.secret.content, policyKey,
        stateKey: { ...stateKey, version: current.secret.content.stateKey.version + 1 } } };
      assertSuccessor(current.secret, secret);
      const scope = vault.scope(target.entryId);
      const [before, after] = [takeMcpServerMaterial(current.secret, scope), takeMcpServerMaterial(secret, scope)];
      try {
        const policy = sealNextMcpPolicy(after, sealed.policyRevision, openMcpPolicy(before, sealed));
        const state = sealed.tokenState
          ? await this.resealTokens(before, after, await takeLease(clock, operation, path, { purpose: sealed.connectionState === 'reconnectRequired' ? 'reconnect' : 'refresh', waitMs: LEASE_WAIT_MS })) : {};
        const update = await vault.sealUpdate(current, secret);
        vault.assertCurrent();
        await operation.request(`${path}/state-key-rotation`, 'POST', {
          update, newStateKeyVersion: after.stateKeyVersion, expectedPolicyRevision: sealed.policyRevision, policy, ...state,
        });
        await vault.noteSaved(current);
      } finally {
        before.release();
        after.release();
      }
    }, { unattended: true });
    await data.forgetEndedMcpGrants(ended).catch(() => undefined);
    await data.refreshAfterWrite().catch(() => undefined);
    changed();
  }

  private async resealTokens(before: McpServerMaterial, after: McpServerMaterial, lease: Awaited<ReturnType<typeof takeLease>>): Promise<object> {
    const tokens = readTokenState(before, lease);
    if (!tokens) throw new Error('The token state does not belong to this server');
    const { scope, keys, stateKeyVersion } = after;
    return {
      leaseToken: lease.leaseToken, expectedStateRevision: lease.stateRevision,
      tokenState: sealMcpTokenState(keys.stateKey, { ...scope, stateRevision: nextStateRevision(lease.stateRevision), stateKeyVersion }, tokens),
    };
  }

  /** Renews a sign-in that nobody used for long, before the provider forgets it. */
  async keepAlive(target: McpTarget, operation: WorkspaceOperation): Promise<void> {
    const { vaults, platform, connections, changed } = this.deps;
    const path = mcpServerPath(target.vaultId, target.entryId);
    const material = await vaults.open(target.vaultId, operation, async vault =>
      takeMcpServerMaterial((await vault.readServer(target.entryId)).secret, vault.scope(target.entryId)), { unattended: true });
    try {
      const { auth } = material;
      if (auth.kind !== 'oauth') return;
      const { stateRevision, tokenState } = await operation.request(path, 'GET') as McpServerResponse;
      if (!this.isDue(readTokenState(material, { stateRevision, tokenState }))) return;
      const oauth = oauthFor(platform, operation);
      // Without access the answer, and with it the only copy of a rotated token, would be unreadable.
      if (!await platform.access.contains([new URL(auth.issuer).origin])) return;
      const server = await findAuthorizationServer(oauth, auth.issuer, operation.signal);
      if (!await platform.access.contains(signInOrigins(server))) return;

      let lease = await takeLease(platform.clock, operation, path, { purpose: 'refresh', waitMs: 0 });
      // The lease returns the newest state; somebody may have renewed it since.
      const tokens = readTokenState(material, lease);
      if (!tokens || !this.isDue(tokens)) return;
      const first = await refreshTokens(oauth, server, tokens, auth.resource);
      let outcome = first;
      if ('failure' in first && first.failure === 'unknown') {
        // The provider may have used the token up. Sending it again can end the whole session, so not while its access token works.
        if (tokens.accessTokenExpiresAt === null || Date.parse(tokens.accessTokenExpiresAt) > platform.clock.now() + RETRY_AFTER_UNKNOWN_MS) return;
        await platform.clock.sleep(RETRY_AFTER_UNKNOWN_MS, operation.signal);
        const { stateRevision: sent } = lease;
        lease = await takeLease(platform.clock, operation, path, { purpose: 'refresh', waitMs: 0, leaseToken: lease.leaseToken });
        if (lease.stateRevision !== sent) return;
        outcome = await refreshTokens(oauth, server, tokens, auth.resource);
      }
      if ('grant' in outcome) {
        await storeTokenState(platform.clock, operation, path, 'token-state', material, lease, renewedTokenState(tokens, outcome.grant, platform.clock.now()));
        changed();
      } else if (isDead(outcome.failure, outcome !== first, tokens.clientId)) connections.markBroken(target, lease.stateRevision);
    } finally {
      material.release();
    }
  }

  private isDue(tokens: McpTokenStateV1 | null): boolean {
    if (!tokens?.refreshToken) return false;
    const obtained = Date.parse(tokens.obtainedAt);
    const age = tokens.refreshTokenExpiresAt ? (Date.parse(tokens.refreshTokenExpiresAt) - obtained) / 2
      : DEFAULT_RENEWAL_AGE_MS * (1 - JITTER + 2 * JITTER * this.deps.random());
    return this.deps.platform.clock.now() >= obtained + age;
  }
}

/** A registration of its own that the provider no longer knows cannot come back; the public document may only be out of reach for now. */
const isDead = (failure: string, repeated: boolean, clientId: string): boolean =>
  failure === 'invalid-grant' || (failure === 'unknown' && repeated) || (failure === 'client-refused' && !clientId.startsWith('https:'));
