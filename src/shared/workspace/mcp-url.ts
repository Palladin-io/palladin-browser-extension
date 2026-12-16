const HIDDEN_QUERY = '?…';

/** The address for the edit form. A query can carry a secret, so only its existence is shown. */
export function shownMcpUrl(url: string): string {
  const query = url.indexOf('?');
  return query < 0 ? url : url.slice(0, query) + HIDDEN_QUERY;
}

/** An edited address that still holds the mark would lose the query without notice. */
export const hidesMcpQuery = (url: string): boolean => url.includes(HIDDEN_QUERY);
