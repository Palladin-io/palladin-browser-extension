/** The host permission for one origin. Match patterns carry no port in every browser, so a port is left out. */
export function originPattern(origin: string): string {
  const { protocol, hostname } = new URL(origin);
  return `${protocol}//${hostname}/*`;
}
