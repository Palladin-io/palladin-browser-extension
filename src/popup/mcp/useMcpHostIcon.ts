import { useEffect, useState } from 'react';
import type { WorkspaceClient } from '../workspace/client';

/** Service icon of a host without an Entry yet; the worker runs the same website-icon lookup as Entry creation. */
export function useMcpHostIcon(client: WorkspaceClient, host: string | null): string | null {
  const [resolved, setResolved] = useState<{ host: string; icon: string } | null>(null);
  useEffect(() => {
    if (!host) return;
    let active = true;
    // Typing a URL passes through many valid hostnames; only a settled one is looked up.
    const timer = setTimeout(() => {
      client.send({ type: 'workspace/mcp-host-icon', host })
        .then(({ icon }) => { if (active && icon) setResolved({ host, icon }); })
        .catch(() => undefined);
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [client, host]);
  return resolved && resolved.host === host ? resolved.icon : null;
}
