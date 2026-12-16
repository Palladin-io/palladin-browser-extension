import { afterEach, describe, expect, it, vi } from 'vitest';
import { listMcpTools } from '@palladin/crypto';
import { FakeMcpProvider, MCP_URL } from '../../test/fake-mcp-provider';
import { EventParser, listUpstreamTools, probeUpstream } from './tools-list';

const URL_ = new URL(MCP_URL);
const KEY = 'synthetic-api-key';
const setup = () => {
  const provider = new FakeMcpProvider();
  provider.apiKey = { name: 'X-Api-Key', value: KEY };
  provider.tools = ['a', 'b', 'c'].map(name => ({ name, description: `Tool ${name}` }));
  return { provider, list: () => listUpstreamTools(provider.fetch, URL_, { 'X-Api-Key': KEY }) };
};
const code = (run: Promise<unknown>) => run.then(() => null, (error: { code?: string }) => error.code);
const sse = (...chunks: string[]) => new Response(new ReadableStream({ start: controller => { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } }),
  { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
afterEach(() => { vi.useRealTimers(); });

describe('tools/list', () => {
  it.each([false, true])('reads every page in both protocol eras (older: %s)', async legacy => {
    const { provider, list } = setup();
    provider.legacy = legacy;
    const pages = await list();
    expect(pages.protocolVersion).toBe(legacy ? '2025-06-18' : '2026-07-28');
    expect(listMcpTools(pages.messages).tools.map(tool => tool.name)).toEqual(['a', 'b', 'c']);
    expect(provider.requests.every(request => request.redirect === 'error' && request.credentials === 'omit')).toBe(true);
  });

  it('hands every answer on exactly as the server wrote it', async () => {
    const { provider, list } = setup();
    const text = '{ "jsonrpc":"2.0", "id":1, "result":{"tools":[{"name":"a","name":"b","annotations":{"x":1e2}}]} }';
    provider.once('POST /mcp', new Response(text, { headers: { 'content-type': 'application/json' } }));
    await expect(list()).resolves.toMatchObject({ messages: [text] });
  });

  it('finds the answer behind notifications and foreign messages of an event stream', async () => {
    const { provider, list } = setup();
    provider.once('POST /mcp', sse(': hi\n\ndata: {"jsonrpc":"2.0","method":"x"}\n\nda', 'ta: {"jsonrpc":"2.0","id":9,"result":{}}\r\n\r\ndata: {"jsonrpc":"2.0","id":1,', '"result":{"tools":[]}}\n\n'));
    await expect(list()).resolves.toMatchObject({ messages: ['{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}'] });
  });

  it.each(['https://other.example.com/mcp', 'http://mcp.example.com/mcp', 'https://mcp.example.com/other', 'https://127.0.0.1/mcp'])('sends the key to no redirect target (%s)', async location => {
    const { provider, list } = setup();
    provider.once('POST /mcp', new Response(null, { status: 307, headers: { location } }));
    await expect(code(list())).resolves.toBe('unreachable');
    expect(provider.requests).toHaveLength(1);
  });

  it('stops at the size limit over all pages and at 100 pages', async () => {
    const { provider, list } = setup();
    provider.once('POST /mcp', new Response(new ReadableStream({ pull: controller => controller.enqueue(new Uint8Array(1_048_576)) }), { headers: { 'content-type': 'application/json' } }));
    await expect(code(list())).resolves.toBe('too-large');
    const endless = setup();
    endless.provider.tools = Array.from({ length: 202 }, (_, index) => ({ name: `t${index}` }));
    await expect(code(endless.list())).resolves.toBe('too-large');
    expect(endless.provider.requests).toHaveLength(100);
  });

  it('gives up on a stream that stays silent', async () => {
    vi.useFakeTimers();
    const { provider, list } = setup();
    provider.once('POST /mcp', new Response(new ReadableStream({}), { headers: { 'content-type': 'text/event-stream' } }));
    const result = code(list());
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toBe('timeout');
  });

  it.each([
    ['another media type', new Response('{}', { headers: { 'content-type': 'text/html' } }), 'invalid-response'],
    ['an answer to another request', Response.json({ jsonrpc: '2.0', id: 7, result: { tools: [] } }), 'invalid-response'],
    ['an error', Response.json({ jsonrpc: '2.0', id: 1, error: { code: -1, message: KEY } }), 'rejected'],
    ['a refused key', new Response(null, { status: 403 }), 'unauthorized'],
    ['an error only a newer server sends', Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32020 } }, { status: 400 }), 'rejected'],
  ])('fails on %s without repeating server text', async (_name, reply, expected) => {
    const { provider, list } = setup();
    provider.once('POST /mcp', reply);
    const error = await list().catch((cause: Error) => cause) as Error & { code: string };
    expect(error.code).toBe(expected);
    expect(`${error.message}${error.stack}`).not.toContain(KEY);
    expect(provider.requests).toHaveLength(1);
  });

  it('leaves an incomplete or input-demanding list to the core, which refuses it', async () => {
    for (const result of [{ tools: [], nextCursor: 7 }, { tools: [], resultType: 'input_required' }]) {
      const { provider, list } = setup();
      provider.once('POST /mcp', Response.json({ jsonrpc: '2.0', id: 1, result }));
      const { messages } = await list();
      expect(() => listMcpTools(messages)).toThrow();
    }
  });
});

describe('the request without credentials', () => {
  it('asks an older server a second time and reports its challenge', async () => {
    const provider = new FakeMcpProvider();
    provider.legacy = true;
    await expect(probeUpstream(provider.fetch, URL_)).resolves.toEqual({ status: 401, challenge: 'Bearer realm="mcp"' });
    expect(provider.requests.map(request => (JSON.parse(request.body) as { method: string }).method)).toEqual(['tools/list', 'initialize']);
  });
});

it('reads the same events for every chunking', () => {
  const stream = new TextEncoder().encode(': comment\r\nevent: message\r\ndata: {"a":\r\ndata: "ż"}\r\n\r\ndata:second\n\nid: 7\nretry: 1\n\rdata: third\r\r');
  for (let size = 1; size <= stream.length; size++) {
    const parser = new EventParser();
    const events: string[] = [];
    for (let index = 0; index < stream.length; index += size) events.push(...parser.push(stream.subarray(index, index + size)));
    expect(events, `chunks of ${size}`).toEqual(['{"a":\n"ż"}', 'second', 'third']);
  }
});
