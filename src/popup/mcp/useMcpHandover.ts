import { useEffect, useRef, useState } from 'react';
import type { WorkspaceResults } from '../../shared/workspace/commands';
import type { WorkspaceClient } from '../workspace/client';

/** Shows what the web panel handed over, but never takes the member out of an open form. */
export function useMcpHandover(client: WorkspaceClient, formOpen: boolean, show: (handover: WorkspaceResults['workspace/mcp-handover']) => void): void {
  const [revision, setRevision] = useState(0);
  const latest = useRef(show);
  latest.current = show;
  useEffect(() => {
    const changed = (raw: unknown) => { if ((raw as { type?: unknown } | null)?.type === 'mcp-handover/changed') setRevision(value => value + 1); };
    const events = typeof chrome === 'undefined' ? undefined : chrome.runtime?.onMessage;
    events?.addListener(changed);
    return () => events?.removeListener(changed);
  }, []);
  useEffect(() => {
    if (formOpen) return;
    let active = true;
    client.send({ type: 'workspace/mcp-handover' })
      .then(handover => { if (active && handover && (handover.open || handover.offered)) latest.current(handover); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [client, formOpen, revision]);
}
