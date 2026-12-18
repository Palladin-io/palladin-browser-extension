/** Requests to MCP servers and their authorization servers: addresses nobody has vouched for. Worker only. */
import { mcpServerOrigin } from '@palladin/crypto';

export type McpUpstreamCode =
  | 'invalid-url' | 'unreachable' | 'timeout' | 'too-large' | 'invalid-response' | 'unauthorized' | 'not-found' | 'rejected';

/** Holds no URL, header or server text, because any of them may carry a secret. */
export class McpUpstreamError extends Error {
  constructor(readonly code: McpUpstreamCode) {
    super(code);
    this.name = 'McpUpstreamError';
  }
}

/**
 * An `https:` address with a public host name, or null. The core decides, as it does for the stored
 * `server.url`: no IP literal, no local name, no user info, no fragment. What the name resolves to
 * stays unknown, because a browser does not show it.
 */
export function publicHttpsUrl(text: unknown): URL | null {
  // A saved server must name its scheme exactly so; the core refuses it otherwise when it seals or opens the Entry.
  if (typeof text !== 'string' || !text.startsWith('https://') || text.includes('\\')) return null;
  try {
    const origin = mcpServerOrigin(text);
    const url = new URL(text);
    return url.origin === origin ? url : null;
  } catch {
    return null;
  }
}

export interface UpstreamRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** Only for public metadata: a browser does not say where a redirect leads before it sends the request again. */
  followRedirects?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** Cookies and the referrer never go along; a redirected answer counts only from another public https address. */
export async function sendUpstream(fetcher: typeof fetch, url: URL, request: UpstreamRequest): Promise<Response> {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  let response: Response;
  try {
    response = await fetcher(url.href, {
      method: request.method ?? 'GET',
      headers: request.headers ?? {},
      ...(request.body === undefined ? {} : { body: request.body }),
      redirect: request.followRedirects ? 'follow' : 'error',
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
    });
  } catch {
    throw new McpUpstreamError(timeout.aborted ? 'timeout' : 'unreachable');
  }
  if (response.redirected && !publicHttpsUrl(response.url)) {
    void response.body?.cancel().catch(() => undefined);
    throw new McpUpstreamError('invalid-url');
  }
  return response;
}

/** What one operation may still read, over all its answers and after decompression. */
export class ByteAllowance {
  constructor(private left: number) {}
  take(bytes: number): void {
    this.left -= bytes;
    if (this.left < 0) throw new McpUpstreamError('too-large');
  }
}

/** The body in chunks; stops the transfer as soon as the allowance is used up or the server goes silent. */
export async function* readChunks(response: Response, allowance: ByteAllowance, silenceMs?: number): AsyncGenerator<Uint8Array> {
  if (!response.body) return;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await withinSilence(reader.read(), silenceMs);
      if (done) return;
      allowance.take(value.byteLength);
      yield value;
    }
  } catch (error) {
    throw error instanceof McpUpstreamError ? error : new McpUpstreamError(isTimeout(error) ? 'timeout' : 'invalid-response');
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

async function withinSilence<T>(read: Promise<T>, silenceMs: number | undefined): Promise<T> {
  if (silenceMs === undefined) return read;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new McpUpstreamError('timeout')), silenceMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const isTimeout = (error: unknown): boolean => error instanceof DOMException && error.name === 'TimeoutError';

export async function readText(response: Response, allowance: ByteAllowance): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  try {
    for await (const chunk of readChunks(response, allowance)) text += decoder.decode(chunk, { stream: true });
    return text + decoder.decode();
  } catch (error) {
    throw error instanceof McpUpstreamError ? error : new McpUpstreamError('invalid-response');
  }
}

export function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
