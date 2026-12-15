// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import { usePendingGrants } from './usePendingGrants';
import { createWorkspaceClient } from './client';

const submission = (submissionId: string) => ({ submissionId, agentId: 'agent', agentName: 'Agent', submissionKind: 1,
  entryType: 1, target: { kind: 'new' }, state: 'pending', createdAt: '2026-12-01T00:00:00Z' });

function inbox(pending: number, submissions: WorkspaceReply) {
  return vi.fn(async (command: WorkspaceCommand): Promise<WorkspaceReply> => command.type === 'workspace/submissions'
    ? submissions : { ok: true, data: { pending, active: 0, expired: 0, revoked: 0, consumed: 0, denied: 0 } });
}

it('invalidates Inbox and Logs immediately on a worker realtime notification', async () => {
  let listener!: (message: unknown) => void;
  const removeListener = vi.fn();
  vi.stubGlobal('chrome', { runtime: { onMessage: { addListener: (next: typeof listener) => { listener = next; }, removeListener } } });
  try {
    const client = createWorkspaceClient(inbox(1, { ok: true, data: { items: [] } }));
    const invalidate = vi.spyOn(client, 'invalidate');
    const { result, unmount } = renderHook(() => usePendingGrants(client));
    await waitFor(() => expect(result.current.badge).toBe('1'));
    act(() => listener({ type: 'workspace/changed' }));
    expect(invalidate).toHaveBeenCalledWith(['workspace/grants', 'workspace/audit']);
    await waitFor(() => expect(result.current.revision).toBe(2));
    unmount();
    expect(removeListener).toHaveBeenCalledWith(listener);
  } finally { vi.unstubAllGlobals(); }
});

it('counts pending agent submissions together with pending grant requests', async () => {
  const client = createWorkspaceClient(inbox(2, { ok: true, data: { items: [submission('a'), submission('b'), submission('c')] } }));
  const { result } = renderHook(() => usePendingGrants(client));
  await waitFor(() => expect(result.current.badge).toBe('5'));
});

it('keeps the grant count when the member may not review submissions', async () => {
  const client = createWorkspaceClient(inbox(2, { ok: false, code: 'forbidden', httpStatus: 403 }));
  const { result } = renderHook(() => usePendingGrants(client));
  await waitFor(() => expect(result.current.badge).toBe('2'));
});
