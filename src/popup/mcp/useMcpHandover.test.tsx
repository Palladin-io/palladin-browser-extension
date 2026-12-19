// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceReply } from '../../shared/workspace/commands';
import { createWorkspaceClient } from '../workspace/client';
import { useMcpHandover } from './useMcpHandover';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const open = { vaultId: 'vault-1', entryId: 'mcp-1' };

function setup(formOpen: boolean) {
  const listeners = new Set<(raw: unknown) => void>();
  vi.stubGlobal('chrome', { runtime: { onMessage: { addListener: (listener: never) => listeners.add(listener), removeListener: (listener: never) => listeners.delete(listener) } } });
  const worker = { data: { open: null as typeof open | null, offered: false } };
  const client = createWorkspaceClient(async (): Promise<WorkspaceReply> => ({ ok: true, data: worker.data }));
  const show = vi.fn();
  const hook = renderHook((props: { formOpen: boolean }) => useMcpHandover(client, props.formOpen, show), { initialProps: { formOpen } });
  return { worker, show, hook, notify: () => act(() => { for (const listener of listeners) listener({ type: 'mcp-handover/changed' }); }) };
}

describe('useMcpHandover', () => {
  it('shows a request that arrives while the popup is open', async () => {
    const { worker, show, notify } = setup(false);
    await act(async () => undefined);
    expect(show).not.toHaveBeenCalled();
    worker.data = { open, offered: false };
    notify();
    await waitFor(() => expect(show).toHaveBeenCalledWith({ open, offered: false }));
  });

  it('waits until an open form is closed', async () => {
    const { worker, show, hook, notify } = setup(true);
    worker.data = { open: null, offered: true };
    notify();
    await act(async () => undefined);
    expect(show).not.toHaveBeenCalled();
    hook.rerender({ formOpen: false });
    await waitFor(() => expect(show).toHaveBeenCalledWith({ open: null, offered: true }));
  });
});
