import { validShareProtection } from '../../shared/workspace/sharing-input';
import {
  workspaceCommandSchema,
  type WorkspaceCommand,
  type WorkspaceErrorCode,
  type WorkspaceReply,
} from '../../shared/workspace/commands';
import type { AuditLogItem, Page } from '../../shared/workspace/contracts';

export class WorkspaceError extends Error {
  constructor(readonly code: WorkspaceErrorCode, readonly httpStatus?: number) {
    super(code);
  }
}
export interface WorkspaceSession {
  getKeys(): object | null;
  getAccessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<string | null>;
}
export interface WorkspaceOperation {
  signal: AbortSignal;
  assertCurrent(): void;
  /** `beforeSend` runs immediately before every fetch, including the retry after a token refresh. */
  request(path: string, method: string, body?: object, beforeSend?: () => void): Promise<unknown>;
}
export interface WorkspaceDependencies {
  actions?: {
    handle(
      command: WorkspaceCommand,
      operation: WorkspaceOperation,
    ): Promise<WorkspaceReply | null>;
    attachAuditReasons?(page: Page<AuditLogItem>, operation: WorkspaceOperation): Promise<Page<AuditLogItem>>;
    clear(): void;
  };
  session: WorkspaceSession;
  apiUrl(): string;
  fetch: typeof fetch;
}

export class WorkspaceService {
  private readonly pending = new Set<AbortController>();
  constructor(private readonly deps: WorkspaceDependencies) {}

  lock(): void {
    for (const controller of this.pending) controller.abort();
    this.pending.clear();
    this.deps.actions?.clear();
  }

  async handle(raw: unknown): Promise<WorkspaceReply | null> {
    if (
      typeof raw !== 'object' ||
      raw === null ||
      !('type' in raw) ||
      typeof raw.type !== 'string' ||
      !raw.type.startsWith('workspace/')
    )
      return null;
    const parsed = workspaceCommandSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, code: 'invalid' };
    const controller = new AbortController();
    this.pending.add(controller);
    try {
      const command = parsed.data;
      if (
        (command.type === 'workspace/create-share' ||
          command.type === 'workspace/protect-share') &&
        !validShareProtection(command.protection, command.protectionSecret)
      )
        throw new WorkspaceError('invalid');
      const keys = this.deps.session.getKeys(),
        apiUrl = this.deps.apiUrl();
      const assertCurrent = () => {
        if (
          !keys ||
          this.deps.session.getKeys() !== keys ||
          this.deps.apiUrl() !== apiUrl ||
          controller.signal.aborted
        )
          throw new WorkspaceError('locked');
      };
      assertCurrent();
      const operation: WorkspaceOperation = {
        assertCurrent,
        signal: controller.signal,
        request: async (path, method, body, beforeSend) => {
          assertCurrent();
          const result = await this.request(path, method, body, beforeSend);
          assertCurrent();
          return result;
        },
      };
      const action = await this.deps.actions?.handle(command, operation);
      assertCurrent();
      if (action) return action;
      const route = this.route(command);
      let data = await this.request(route.path, route.method, route.body);
      assertCurrent();
      if (command.type === 'workspace/audit' && this.deps.actions?.attachAuditReasons) {
        data = await this.deps.actions.attachAuditReasons(data as Page<AuditLogItem>, operation);
        assertCurrent();
      }
      return {
        ok: true,
        data: (route.method === 'GET' ? data : null) as Extract<
          WorkspaceReply,
          { ok: true }
        >['data'],
      };
    } catch (error) {
      return {
        ok: false,
        ...(error instanceof WorkspaceError && error.httpStatus ? { httpStatus: error.httpStatus } : {}),
        code: controller.signal.aborted
          ? 'locked'
          : error instanceof WorkspaceError
            ? error.code
            : 'internal',
      };
    } finally {
      this.pending.delete(controller);
    }
  }

  private route(command: WorkspaceCommand): {
    path: string;
    method: string;
    body?: object;
  } {
    const query = (values: Record<string, string | undefined>) => {
      const params = new URLSearchParams({ pageSize: '30' });
      for (const [key, value] of Object.entries(values))
        if (value) params.set(key, value);
      return params.toString();
    };
    switch (command.type) {
      case 'workspace/my-shares':
        return { path: `/api/entry-sharing?${query({ cursor: command.cursor })}`, method: 'GET' };
      case 'workspace/grant-summary':
        return { path: '/api/grants/summary', method: 'GET' };
      case 'workspace/grant-reason':
      case 'workspace/review-grant':
      case 'workspace/approve-grant':
      case 'workspace/detail':
      case 'workspace/sign-in':
      case 'workspace/field':
      // Not implemented in this design revision (CVT-362): the reveal fails closed.
      case 'workspace/passkey-key':
      case 'workspace/create-share':
      case 'workspace/discard-share':
        throw new WorkspaceError('invalid');
      case 'workspace/grants':
        return {
          path: `/api/grants?${query({ cursor: command.cursor, status: command.status, agentId: command.agentId, entryId: command.entryId, vaultId: command.vaultId })}`,
          method: 'GET',
        };
      case 'workspace/audit':
        return {
          path: `/api/audit-logs?${query({ cursor: command.cursor, entryId: command.entryId, vaultId: command.vaultId, eventType: command.eventType })}`,
          method: 'GET',
        };
      case 'workspace/members':
        return { path: '/api/organization/member-directory', method: 'GET' };
      case 'workspace/agents':
        return { path: '/api/agents', method: 'GET' };
      case 'workspace/deny':
        return {
          path: `/api/vaults/${command.vaultId}/grants/${command.grantId}/deny`,
          method: 'PUT',
          body: command.reason ? { reason: command.reason } : {},
        };
      case 'workspace/revoke-grant':
        return {
          path: `/api/vaults/${command.vaultId}/grants/${command.grantId}`,
          method: 'DELETE',
          body: {},
        };
      case 'workspace/shares':
        return {
          path: `${this.sharingPath(command)}?${query({ cursor: command.cursor })}`,
          method: 'GET',
        };
      case 'workspace/revoke-share':
        return {
          path: `${this.sharingPath(command)}/${command.shareId}`,
          method: 'DELETE',
        };
      case 'workspace/protect-share':
        return {
          path: `${this.sharingPath(command)}/${command.shareId}/protection`,
          method: 'PUT',
          body: {
            protection: command.protection,
            protectionSecret: command.protectionSecret,
          },
        };
    }
  }

  private sharingPath(scope: { vaultId: string; entryId: string }): string {
    return `/api/vaults/${scope.vaultId}/entries/${scope.entryId}/sharing`;
  }

  private async request(
    path: string,
    method: string,
    body?: object,
    beforeSend?: () => void,
  ): Promise<unknown> {
    const keys = this.deps.session.getKeys();
    const apiUrl = this.deps.apiUrl();
    const controller = new AbortController();
    const assertCurrent = () => {
      if (
        !keys ||
        this.deps.session.getKeys() !== keys ||
        this.deps.apiUrl() !== apiUrl ||
        controller.signal.aborted
      )
        throw new WorkspaceError('locked');
    };
    assertCurrent();
    this.pending.add(controller);
    try {
      let token = await this.deps.session.getAccessToken().catch(() => { throw new WorkspaceError('session'); });
      assertCurrent();
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!token) throw new WorkspaceError('locked');
        beforeSend?.();
        const response = await this.deps.fetch(
          `${apiUrl.replace(/\/$/, '')}${path}`,
          {
            method,
            headers: {
              Authorization: `Bearer ${token}`,
              ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
              'X-Palladin-Vault-Protocol': '2',
              'X-Palladin-Sync-Policy': '2',
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: controller.signal,
            cache: 'no-store',
            redirect: 'error',
            credentials: 'omit',
          },
        ).catch(() => { throw new WorkspaceError('transport'); });
        assertCurrent();
        if (response.status === 401 && attempt === 0) {
          await response.body?.cancel();
          token = await this.deps.session.refreshAccessToken().catch(() => { throw new WorkspaceError('refresh', 401); });
          assertCurrent();
          continue;
        }
        if (!response.ok)
          throw new WorkspaceError(
            response.status === 403
              ? 'forbidden'
              : response.status === 409
                ? 'conflict'
                : response.status === 401
                  ? 'locked'
                  : 'network',
            response.status,
          );
        const data: unknown =
          response.status === 204 ||
          response.headers.get('content-length') === '0'
            ? null
            : await response.json().catch(() => { throw new WorkspaceError('response', response.status); });
        assertCurrent();
        return data;
      }
      throw new WorkspaceError('locked');
    } finally {
      this.pending.delete(controller);
    }
  }
}
