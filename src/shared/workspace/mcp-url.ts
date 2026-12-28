const HIDDEN = '…';

/** The address as the popup shows it. A query can carry a secret, so its names stay and its values do not. */
export function shownMcpUrl(url: string): string {
  const query = url.indexOf('?');
  if (query < 0) return url;
  const parts = url.slice(query + 1).split('&').map(part => part.includes('=') ? `${part.slice(0, part.indexOf('='))}=${HIDDEN}` : part && HIDDEN);
  return `${url.slice(0, query)}?${parts.join('&')}`;
}

/** An edited address that still holds the mark would lose the query without notice. */
export const hidesMcpQuery = (url: string): boolean => url.includes(HIDDEN);
