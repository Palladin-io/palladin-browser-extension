/**
 * Reads a typed URL or a pasted `mcpServers` / `servers` configuration. Local only: nothing of it is sent or logged here.
 * The popup reads it to show the host at once; the worker reads it again with the host rule of the core, which decides.
 */

export interface McpHeader { name: string; value: string }
export interface McpSourceServer {
  name: string | null;
  url: string;
  /** The ASCII host of the core. */
  host: string;
  /** Null means that the client detects the authentication. A null secret is a placeholder the member has to replace. */
  auth: { kind: 'header'; headerName: string; prefix: string; secret: string | null } | null;
  extraHeaders: McpHeader[];
  /** Several headers that usually carry a key: the member chooses, and nothing is saved before that. */
  keyHeaderCandidates: string[];
  droppedHeaders: { name: string; reason: 'placeholder' | 'forbidden' }[];
}
export interface McpSource {
  servers: McpSourceServer[];
  rejected: { name: string | null; reason: 'stdio' | 'placeholder' | 'invalid-url' | 'local-url' | 'not-a-configuration' }[];
}

const KEY_HEADERS = new Set(['x-api-key', 'api-key', 'x-auth-token', 'x-access-token', 'private-token', 'x-goog-api-key']);
// Set by the transport or the browser, never by a configuration.
const FORBIDDEN_HEADER = /^(host|accept|cookie|connection|transfer-encoding|origin|content-.*|mcp-.*)$/i;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const PLACEHOLDER = /\$\{[^}]*\}/;
export const MAX_EXTRA_HEADERS = 16;

export const isMcpHeaderName = (name: string): boolean => HEADER_NAME.test(name) && !FORBIDDEN_HEADER.test(name);

type HostOf = (url: string) => string | null;

function publicHost(text: string): string | null {
  // As strict as the core, which decides in the worker: an exact scheme, no backslash, no `@` or `%` in the host part.
  if (!text.startsWith('https://') || text.includes('\\') || /[@%]/.test(text.slice(8).split(/[/?#]/)[0]!)) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !isLocalAddress(text) ? url.hostname : null;
  } catch { return null; }
}

export function readMcpSource(text: string, hostOf: HostOf = publicHost): McpSource {
  const value = text.trim();
  if (!value.startsWith('{')) return collect([[null, { url: value }]], hostOf);
  let servers: unknown;
  try {
    const configuration = JSON.parse(value) as { mcpServers?: unknown; servers?: unknown };
    servers = configuration.mcpServers ?? configuration.servers;
  } catch { /* Reported below. */ }
  return isRecord(servers) ? collect(Object.entries(servers), hostOf) : { servers: [], rejected: [{ name: null, reason: 'not-a-configuration' }] };
}

function collect(entries: [string | null, unknown][], hostOf: HostOf): McpSource {
  const source: McpSource = { servers: [], rejected: [] };
  for (const [name, entry] of entries) {
    const server = readServer(name, isRecord(entry) ? entry : {}, hostOf);
    if (typeof server === 'string') source.rejected.push({ name, reason: server });
    else source.servers.push(server);
  }
  return source;
}

function readServer(name: string | null, entry: Record<string, unknown>, hostOf: HostOf): McpSourceServer | McpSource['rejected'][number]['reason'] {
  const url = entry.url ?? entry.serverUrl;
  if (typeof url !== 'string') return typeof entry.command === 'string' || entry.type === 'stdio' ? 'stdio' : 'invalid-url';
  if (PLACEHOLDER.test(url)) return 'placeholder';
  const host = hostOf(url);
  if (host === null) return isLocalAddress(url) ? 'local-url' : 'invalid-url';

  const droppedHeaders: McpSourceServer['droppedHeaders'] = [];
  const headers: McpHeader[] = [];
  const key = keyHeader(entry.headers);
  for (const [headerName, raw] of isRecord(entry.headers) ? Object.entries(entry.headers) : []) {
    if (headerName === key?.name || typeof raw !== 'string') continue;
    if (!isMcpHeaderName(headerName)) droppedHeaders.push({ name: headerName, reason: 'forbidden' });
    else if (PLACEHOLDER.test(raw)) droppedHeaders.push({ name: headerName, reason: 'placeholder' });
    else headers.push({ name: headerName, value: raw.trim() });
  }
  const candidates = key ? [] : headers.filter(header => KEY_HEADERS.has(header.name.toLowerCase())).map(header => header.name);
  return { name, url, host, auth: key && keyAuth(key), extraHeaders: headers.slice(0, MAX_EXTRA_HEADERS), keyHeaderCandidates: candidates, droppedHeaders };
}

/** `Authorization` first; otherwise the only header with one of the usual key names. */
function keyHeader(value: unknown): McpHeader | null {
  if (!isRecord(value)) return null;
  const headers = Object.entries(value).flatMap(([name, header]) => typeof header === 'string' ? [{ name, value: header.trim() }] : []);
  const known = headers.filter(header => KEY_HEADERS.has(header.name.toLowerCase()));
  return headers.find(header => header.name.toLowerCase() === 'authorization') ?? (known.length === 1 ? known[0]! : null);
}

/** `Bearer abc` is sent as a prefix plus the value of the Key Entry. */
export function keyAuth({ name, value }: McpHeader): NonNullable<McpSourceServer['auth']> {
  const scheme = name.toLowerCase() === 'authorization' ? /^(Bearer|Basic) +/i.exec(value) : null;
  const secret = scheme ? value.slice(scheme[0].length) : value;
  return { kind: 'header', headerName: name, prefix: scheme ? `${scheme[1]} ` : '', secret: secret && !PLACEHOLDER.test(secret) ? secret : null };
}

/** An address that can only be reached from one machine or network. */
function isLocalAddress(text: string): boolean {
  try {
    const { protocol, hostname } = new URL(text);
    const host = hostname.replace(/\.$/, '');
    return protocol === 'https:' && (/^(\d+\.){3}\d+$/.test(host) || host.startsWith('[') || /(^|\.)(localhost|local|internal)$/.test(host));
  } catch { return false; }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
