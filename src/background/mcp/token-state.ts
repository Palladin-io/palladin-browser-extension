/** The lease and the revision-checked write of a token state. One holder at a time may renew or replace a sign-in. */
import { mcpServerOrigin, openMcpTokenState, sealMcpTokenState, type McpObjectEnvelope, type McpTokenStateV1 } from '@palladin/crypto';
import type { McpClock } from './platform';
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';
import type { McpServerMaterial } from '../workspace/mcp-server';

const STORE_WINDOW_MS = 10 * 60_000;
const LEASE_RENEWAL_MS = 25_000;
const MAX_RETRY_DELAY_MS = 30_000;

export interface McpLease {
  leaseToken: string;
  /** The last revision ever written, also after the state was deleted; null when there never was one. */
  stateRevision: string | null;
  tokenState: McpObjectEnvelope | null;
}

export const nextStateRevision = (stateRevision: string | null): string => stateRevision === null ? '1' : (BigInt(stateRevision) + 1n).toString();

/** Waits up to `waitMs` for another holder. */
export async function takeLease(
  clock: McpClock, operation: WorkspaceOperation, path: string, options: { purpose: 'refresh' | 'reconnect'; waitMs: number; leaseToken?: string },
): Promise<McpLease> {
  const until = clock.now() + options.waitMs;
  for (;;) {
    try {
      return await operation.request(`${path}/refresh-lease`, 'POST',
        { purpose: options.purpose, ...(options.leaseToken ? { leaseToken: options.leaseToken } : {}) }) as McpLease;
    } catch (error) {
      const left = until - clock.now();
      if (!(error instanceof WorkspaceError) || error.reason !== 'mcp-lease-held' || left <= 0) throw error;
      await clock.sleep(Math.min(error.retryAfterMs ?? 5_000, left), operation.signal);
    }
  }
}

/** Null when the state does not belong to this server, sign-in and key, or cannot be read. */
export function readTokenState({ scope, keys, stateKeyVersion, auth, serverUrl }: McpServerMaterial, lease: Pick<McpLease, 'stateRevision' | 'tokenState'>): McpTokenStateV1 | null {
  if (auth.kind !== 'oauth' || !lease.tokenState || lease.stateRevision === null) return null;
  try {
    return openMcpTokenState(keys.stateKey,
      { ...scope, stateRevision: lease.stateRevision, stateKeyVersion, issuer: auth.issuer, serverOrigin: mcpServerOrigin(serverUrl) }, lease.tokenState);
  } catch {
    return null;
  }
}

/**
 * Writes the only copy of new tokens. The provider has used up the old ones already, so a failure that may pass is
 * retried for ten minutes while the lease is kept; whoever took the lease or wrote first ends it.
 */
export async function storeTokenState(
  clock: McpClock, operation: WorkspaceOperation, path: string, route: 'token-state' | 'reconnection', material: McpServerMaterial, lease: McpLease, tokens: McpTokenStateV1,
): Promise<void> {
  const { keys, scope, stateKeyVersion } = material;
  const body = {
    leaseToken: lease.leaseToken, expectedStateRevision: lease.stateRevision,
    tokenState: sealMcpTokenState(keys.stateKey, { ...scope, stateRevision: nextStateRevision(lease.stateRevision), stateKeyVersion }, tokens),
  };
  const until = clock.now() + STORE_WINDOW_MS;
  let leaseSince = clock.now();
  for (let delay = 1_000; ; delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS)) {
    try {
      await operation.request(`${path}/${route}`, 'PUT', body);
      return;
    } catch (error) {
      if (!mayPass(error) || clock.now() >= until) throw error;
      await clock.sleep(Math.min(Math.max((error as WorkspaceError).retryAfterMs ?? 0, delay), MAX_RETRY_DELAY_MS), operation.signal);
    }
    if (clock.now() - leaseSince < LEASE_RENEWAL_MS) continue;
    leaseSince = clock.now();
    await takeLease(clock, operation, path, { purpose: route === 'reconnection' ? 'reconnect' : 'refresh', waitMs: 0, leaseToken: lease.leaseToken }).catch(() => undefined);
  }
}

const mayPass = (error: unknown): boolean => error instanceof WorkspaceError && ['transport', 'network', 'response', 'refresh'].includes(error.code)
  && (error.httpStatus === undefined || error.httpStatus >= 500 || error.httpStatus === 429 || error.httpStatus === 408);
