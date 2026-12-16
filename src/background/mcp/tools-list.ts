/** `tools/list` of one MCP server over Streamable HTTP, in both protocol eras. */
import { ByteAllowance, McpUpstreamError, parseObject, readChunks, readText, sendUpstream } from './http';

const MODERN_VERSION = '2026-07-28';
const LEGACY_VERSION = '2025-11-25';
const LEGACY_VERSIONS = [LEGACY_VERSION, '2025-06-18', '2025-03-26', '2024-11-05'];
const HEADER_MISMATCH = -32020;
const MISSING_CLIENT_CAPABILITY = -32021;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;
const MAX_CATALOG_BYTES = 8_388_608;
const MAX_CATALOG_PAGES = 100;
const MAX_REJECTION_BYTES = 65_536;
const REQUEST_TIMEOUT_MS = 120_000;
const STREAM_SILENCE_MS = 60_000;
const SESSION_ID = /^[\x21-\x7e]{1,1024}$/;

export interface McpToolPages {
  /** The raw text of every answer: only the core reads the tools, because parsing here would lose repeated keys. */
  messages: string[];
  protocolVersion: string;
}

interface Era { version: string; session: string | null; modern: boolean }
interface RpcAnswer { text: string; result?: Record<string, unknown>; error?: Record<string, unknown> }

/** `headers` are the credential and the extra headers of the member; they go to `url` alone. */
export async function listUpstreamTools(
  fetcher: typeof fetch, url: URL, headers: Readonly<Record<string, string>>, signal?: AbortSignal,
): Promise<McpToolPages> {
  const client = new ToolsClient(fetcher, url, headers, signal);
  return client.list();
}

/**
 * What the server answers without any credential. The extra headers are left out as well: they may be secret,
 * and a missing sign-in is all this request has to show.
 */
export async function probeUpstream(fetcher: typeof fetch, url: URL, signal?: AbortSignal): Promise<{ status: number; challenge: string | null }> {
  const client = new ToolsClient(fetcher, url, {}, signal, false);
  const modern = await client.probe('tools/list');
  // An older server may refuse the request before it looks at the missing sign-in.
  return [400, 404, 405, 406].includes(modern.status) ? client.probe('initialize') : modern;
}

class ToolsClient {
  private era: Era = { version: MODERN_VERSION, session: null, modern: true };
  private lastId = 0;
  private readonly allowance = new ByteAllowance(MAX_CATALOG_BYTES);

  constructor(
    private readonly fetcher: typeof fetch,
    private readonly url: URL,
    private readonly credential: Readonly<Record<string, string>>,
    private readonly signal?: AbortSignal,
    private readonly credentialed = true,
  ) {}

  async probe(method: 'tools/list' | 'initialize'): Promise<{ status: number; challenge: string | null }> {
    if (method === 'initialize') this.era = { version: LEGACY_VERSION, session: null, modern: false };
    const { response } = await this.send(method, method === 'initialize' ? initializeParams() : {});
    void response.body?.cancel().catch(() => undefined);
    return { status: response.status, challenge: response.headers.get('www-authenticate') };
  }

  async list(): Promise<McpToolPages> {
    const messages: string[] = [];
    let answer = await this.firstPage();
    for (;;) {
      messages.push(answer.text);
      const cursor = answer.result?.nextCursor;
      // An empty string is a cursor; what is not one is left to the core, which refuses the list.
      if (typeof cursor !== 'string') return { messages, protocolVersion: this.era.version };
      if (messages.length === MAX_CATALOG_PAGES) throw new McpUpstreamError('too-large');
      answer = await this.request('tools/list', { cursor });
    }
  }

  /** Listing has no side effect, so asking an older server a second time is safe. */
  private async firstPage(): Promise<RpcAnswer> {
    const { id, response } = await this.send('tools/list', {});
    if (![400, 404, 405].includes(response.status)) return this.read(response, id);
    const rejection = parseObject(await readText(response, new ByteAllowance(MAX_REJECTION_BYTES)).catch(() => ''))?.error as Record<string, unknown> | undefined;
    if (rejection?.code === HEADER_MISMATCH || rejection?.code === MISSING_CLIENT_CAPABILITY
      || (rejection?.code === UNSUPPORTED_PROTOCOL_VERSION && !offersLegacyVersion(rejection.data))) throw new McpUpstreamError('rejected');
    await this.initialize();
    return this.request('tools/list', {});
  }

  private async initialize(): Promise<void> {
    this.era = { version: LEGACY_VERSION, session: null, modern: false };
    const { id, response } = await this.send('initialize', initializeParams());
    const session = response.headers.get('mcp-session-id');
    const { result } = await this.read(response, id);
    const version = LEGACY_VERSIONS.find(known => known === result?.protocolVersion);
    if (!version || (session !== null && !SESSION_ID.test(session))) throw new McpUpstreamError('invalid-response');
    this.era = { version, session, modern: false };
    const accepted = await this.post('notifications/initialized', { jsonrpc: '2.0', method: 'notifications/initialized' });
    void accepted.body?.cancel().catch(() => undefined);
    if (!accepted.ok) throw statusError(accepted.status);
  }

  private async request(method: string, params: Record<string, unknown>): Promise<RpcAnswer> {
    const { id, response } = await this.send(method, params);
    return this.read(response, id);
  }

  private async send(method: string, params: Record<string, unknown>): Promise<{ id: number; response: Response }> {
    const id = ++this.lastId;
    const meta = this.era.modern ? { _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
      'io.modelcontextprotocol/clientInfo': clientInfo,
      'io.modelcontextprotocol/clientCapabilities': {},
    } } : {};
    return { id, response: await this.post(method, { jsonrpc: '2.0', id, method, params: { ...params, ...meta } }) };
  }

  private post(method: string, message: object): Promise<Response> {
    return sendUpstream(this.fetcher, this.url, {
      method: 'POST', credentialed: this.credentialed, timeoutMs: REQUEST_TIMEOUT_MS, ...(this.signal ? { signal: this.signal } : {}),
      headers: {
        ...this.credential,
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': this.era.version,
        ...(this.era.modern ? { 'Mcp-Method': method } : {}),
        ...(this.era.session ? { 'Mcp-Session-Id': this.era.session } : {}),
      },
      body: JSON.stringify(message),
    });
  }

  private async read(response: Response, id: number): Promise<RpcAnswer> {
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw statusError(response.status);
    }
    const type = response.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase();
    if (type === 'application/json') return accepted(answerTo(await readText(response, this.allowance), id));
    if (type !== 'text/event-stream') throw new McpUpstreamError('invalid-response');
    const events = new EventParser();
    for await (const chunk of readChunks(response, this.allowance, STREAM_SILENCE_MS)) {
      // Notifications and server requests before the answer are ignored: this client offers no capability.
      for (const event of events.push(chunk)) {
        const answer = answerTo(event, id);
        if (answer) return accepted(answer);
      }
    }
    throw new McpUpstreamError('invalid-response');
  }
}

const clientInfo = { name: 'palladin', version: '1' };
const initializeParams = () => ({ protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo });

function statusError(status: number): McpUpstreamError {
  return new McpUpstreamError(status === 401 || status === 403 ? 'unauthorized' : status === 404 ? 'not-found' : 'invalid-response');
}

function answerTo(text: string, id: number): RpcAnswer | null {
  const message = parseObject(text);
  return message?.id === id ? { text, ...message } as RpcAnswer : null;
}

function accepted(answer: RpcAnswer | null): RpcAnswer {
  if (!answer) throw new McpUpstreamError('invalid-response');
  if (answer.error !== undefined && answer.error !== null) throw new McpUpstreamError('rejected');
  return answer;
}

function offersLegacyVersion(data: unknown): boolean {
  const supported = (data as { supported?: unknown } | null)?.supported;
  return Array.isArray(supported) && supported.some(version => LEGACY_VERSIONS.includes(version as string));
}

/** The `data` of Server-Sent Events, whatever way the stream is cut into chunks. */
export class EventParser {
  private readonly decoder = new TextDecoder('utf-8');
  private line = '';
  private data: string[] = [];
  private afterCarriageReturn = false;

  push(chunk: Uint8Array): string[] {
    const events: string[] = [];
    for (const part of this.decoder.decode(chunk, { stream: true }).split(/(\r|\n)/)) {
      if (part === '') continue;
      const continuesLineEnd = part === '\n' && this.afterCarriageReturn;
      this.afterCarriageReturn = part === '\r';
      if (continuesLineEnd) continue;
      if (part !== '\r' && part !== '\n') { this.line += part; continue; }
      if (this.line === '') {
        if (this.data.length) events.push(this.data.join('\n'));
        this.data = [];
      } else if (this.line.startsWith('data:')) {
        this.data.push(this.line.slice(this.line.startsWith('data: ') ? 6 : 5));
      }
      this.line = '';
    }
    return events;
  }
}
