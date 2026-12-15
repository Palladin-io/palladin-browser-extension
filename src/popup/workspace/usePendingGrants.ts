import { useEffect, useState } from 'react';
import type { SubmissionListItem } from '../../shared/workspace/commands';
import type { WorkspaceClient } from './client';

export function usePendingGrants(client: WorkspaceClient): {
  badge: string | null;
  revision: number;
} {
  const [badge, setBadge] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let pending = false;
    let repeat = false;
    let previousSummary: string | null = null;
    async function refresh(invalidate = false) {
      if (pending) {
        repeat = true;
        return;
      }
      pending = true;
      try {
        const [summary, submissions] = await Promise.all([
          client.send({ type: 'workspace/grant-summary' }),
          // Members without submission review permission still get the grant count.
          client.send({ type: 'workspace/submissions', state: 'pending' }).catch(() => ({ items: [] as SubmissionListItem[] })),
        ]);
        const pendingCount = summary.pending + submissions.items.length;
        if (active) {
          setBadge(
            pendingCount > 99
              ? '99+'
              : pendingCount > 0
                ? String(pendingCount)
                : null,
          );
          const nextSummary = JSON.stringify([summary, submissions.items.map(item => item.submissionId)]);
          if (!invalidate && previousSummary !== null && nextSummary !== previousSummary)
            client.invalidate?.(['workspace/grants', 'workspace/audit']);
          if (invalidate || nextSummary !== previousSummary) setRevision((value) => value + 1);
          previousSummary = nextSummary;
        }
      } catch {
        /* Existing Vault actions remain available when grant access is unavailable. */
      } finally {
        pending = false;
        if (active && repeat) {
          repeat = false;
          void refresh(true);
        }
      }
    }
    const listener = (message: unknown) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === 'workspace/changed'
      ) {
        client.invalidate?.(['workspace/grants', 'workspace/audit']);
        void refresh(true);
      }
    };
    const messages =
      typeof chrome === 'undefined' ? undefined : chrome.runtime?.onMessage;
    messages?.addListener(listener);
    const timer = setInterval(() => void refresh(), 30_000);
    void refresh();
    return () => {
      active = false;
      clearInterval(timer);
      messages?.removeListener(listener);
    };
  }, [client]);
  return { badge, revision };
}
