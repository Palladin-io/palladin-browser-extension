/** A ref for a message that appears outside the visible part of a scrolled form. */
export const revealAlert = (node: HTMLElement | null): void => node?.scrollIntoView?.({ block: 'nearest' });
