import { useEffect, useState } from 'react';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { MCP_RECONNECT_ACTIONS, McpReconnectView, McpServerView } from '../../shared/workspace/mcp';
import type { WorkspaceClient } from '../workspace/client';
import { requestMcpAccess } from './access';

const POLL_MS = 500;
type Action = (typeof MCP_RECONNECT_ACTIONS)[number];

/** Follows a sign-in the worker runs; it goes on without the popup, and `server` carries its outcome after a reopening. */
export function useMcpReconnect(client: WorkspaceClient, { vaultId, id: entryId }: EntryMetadata, server: McpServerView | null, reload: () => Promise<void>) {
  const [view, setView] = useState<McpReconnectView | null>(null);
  useEffect(() => { if (server) setView(server.reconnect); }, [server]);
  const running = view?.phase === 'running';
  useEffect(() => {
    if (!running) return;
    let active = true;
    const timer = setInterval(() => {
      client.send({ type: 'workspace/mcp-reconnect', vaultId, entryId, action: 'state' }).then(next => {
        if (!active) return;
        setView(next);
        // The details also hold the new state and the hosts of the next try.
        if (next?.phase !== 'running') void reload();
      }).catch(() => undefined);
    }, POLL_MS);
    return () => { active = false; clearInterval(timer); };
  }, [client, vaultId, entryId, running, reload]);

  async function send(action: Action) {
    try {
      const next = await client.send({ type: 'workspace/mcp-reconnect', vaultId, entryId, action, ...(action === 'start' && server ? { revision: server.revision } : {}) });
      setView(next);
      if (action === 'dismiss' && next === null) await reload();
    } catch { setView({ phase: 'failed', error: 'failed' }); }
  }
  return {
    view, send: (action: Action) => void send(action),
    /** Called from the click itself, so the browser shows its prompt. */
    start: () => {
      const started = send('start');
      void requestMcpAccess(server?.signInOrigins ?? []).then(async allowed => {
        if (allowed) return;
        await started;
        await send('dismiss');
      });
    },
  };
}
