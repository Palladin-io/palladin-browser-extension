import type { ReactNode } from 'react';

/**
 * Decision bar pinned to the bottom of a scrolling detail pane (Inbox requests):
 * secondary action left, primary right at a 1:2 ratio, or one full-width action.
 * The pane must carry `pinned-detail`.
 */
export function PinnedActions({ children, single = false }: { children: ReactNode; single?: boolean }): React.JSX.Element {
  return <div className={`pinned-actions${single ? ' pinned-actions--single' : ''}`}>{children}</div>;
}
