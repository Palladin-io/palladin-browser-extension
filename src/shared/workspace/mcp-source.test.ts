import { describe, expect, it } from 'vitest';
import fixture from '../../background/mcp/fixtures/config-inputs.json';
import { publicHttpsUrl } from '../../background/mcp/http';
import { keyAuth, readMcpSource } from './mcp-source';

// The popup has no core; both readings of one text have to agree.
describe.each([['popup', undefined], ['worker', (url: string) => publicHttpsUrl(url)?.hostname ?? null]] as const)('MCP configuration in the %s', (_where, hostOf) => {
  it.each(fixture.cases.map(item => [item.name, item] as const))('%s', (_name, item) => {
    const source = readMcpSource(item.input, hostOf);
    expect(source.servers).toEqual(item.servers);
    expect(source.rejected.map(({ name, reason }) => ({ name, reason: reason === 'local-url' ? 'invalid-url' : reason }))).toEqual(item.rejected);
  });

  it('tells a local address from a wrong one', () => {
    for (const url of ['https://localhost:8443/mcp', 'https://192.0.2.10/mcp', 'https://[2001:db8::1]/mcp', 'https://printer.local', 'https://a.internal'])
      expect(readMcpSource(url, hostOf).rejected).toEqual([{ name: null, reason: 'local-url' }]);
    for (const url of ['http://mcp.example.com/mcp', 'mcp', '', 'https://user@mcp.example.com'])
      expect(readMcpSource(url, hostOf).rejected).toEqual([{ name: null, reason: 'invalid-url' }]);
  });

  it('keeps the key out of the extra headers once the member chose its header', () => {
    expect(keyAuth({ name: 'Api-Key', value: 'Bearer synthetic' })).toEqual({ kind: 'header', headerName: 'Api-Key', prefix: '', secret: 'Bearer synthetic' });
    expect(keyAuth({ name: 'authorization', value: 'bearer  synthetic' })).toMatchObject({ prefix: 'bearer ', secret: 'synthetic' });
  });
});

it.each(['HTTPS://mcp.example.com/mcp', 'https:\\\\mcp.example.com\\mcp', 'https://user%40x@mcp.example.com/mcp', 'https://mcp%2Eexample.com/mcp'])('the popup refuses %s as the core does', url => {
  expect(readMcpSource(url).servers).toEqual([]);
  expect(readMcpSource(url, text => publicHttpsUrl(text)?.hostname ?? null).servers).toEqual([]);
});
