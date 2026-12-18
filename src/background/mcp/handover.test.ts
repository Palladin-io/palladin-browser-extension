import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MCP_HANDOVER_CHANNEL, mcpHandoverRequest, type McpHandoverRequest } from '../../shared/messaging/mcp-handover';
import { isBridgeMessage } from '../../shared/messaging/protocol';
import { isPanelSender, McpHandover } from './handover';

const PANEL = 'https://panel.example.test';
const sender = { id: 'own', frameId: 0, tab: { id: 1, incognito: false }, documentId: 'current', origin: PANEL, url: `${PANEL}/vaults` } as chrome.runtime.MessageSender;
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const base = { channel: MCP_HANDOVER_CHANNEL, requestId: id(1) } as const;
const ADD: McpHandoverRequest = { ...base, type: 'add', server: { url: 'https://mcp.example.com/mcp', name: 'Analytics' } };
const OPEN: McpHandoverRequest = { ...base, type: 'open', vaultId: id(2), entryId: id(3), purpose: 'reconnect' };

describe('sender of a handover', () => {
  const check = (changes: object = {}, panelUrl: string | null = PANEL) => isPanelSender({ ...sender, ...changes } as never, 'own', () => 'current', panelUrl);
  it('is the live top frame of the active panel', () => { expect(check()).toBe(true); });
  it.each([
    ['another origin', { origin: 'https://evil.example', url: 'https://evil.example/vaults' }], ['an origin that differs from the URL', { origin: 'https://evil.example' }],
    ['a URL of another site', { url: 'https://evil.example/' }], ['a subdomain', { origin: 'https://x.panel.example.test', url: 'https://x.panel.example.test/' }],
    ['another port', { origin: 'https://panel.example.test:8443', url: 'https://panel.example.test:8443/' }], ['plain HTTP', { origin: 'http://panel.example.test', url: 'http://panel.example.test/' }],
    ['a frame', { frameId: 1 }], ['an older document', { documentId: 'stale' }], ['another extension', { id: 'other' }], ['no tab', { tab: undefined }],
    ['a private window', { tab: { id: 1, incognito: true } }],
  ])('is not %s', (_name, changes) => { expect(check(changes)).toBe(false); });
  it('is not the panel of another connection or of none', () => {
    expect(check({}, 'https://other.example.test')).toBe(false);
    expect(check({}, null)).toBe(false);
  });
});

describe('handover message', () => {
  it.each([
    ['a header', { ...ADD, server: { ...ADD.server, headers: { Authorization: 'Bearer x' } } }], ['a token', { ...ADD, token: 'x' }], ['an API key', { ...ADD, server: { ...ADD.server, apiKey: 'x' } }],
    ['an address for a stored server', { ...OPEN, url: 'https://evil.example' }], ['a name that is too long', { ...ADD, server: { ...ADD.server, name: 'a'.repeat(257) } }],
    ['another purpose', { ...OPEN, purpose: 'delete' }], ['no Entry ID', { ...OPEN, entryId: 'mcp' }], ['another channel', { ...OPEN, channel: 'other' }], ['extra fields in a status', { ...base, type: 'status', account: 'x' }],
  ])('is refused with %s', (_name, message) => {
    expect(mcpHandoverRequest.safeParse(message).success).toBe(false);
    expect(isBridgeMessage({ type: 'mcp-handover/request', request: message })).toBe(false);
  });
});

describe('answers to the panel', () => {
  const state = { unlocked: true, permissions: 8, window: true, now: 0 };
  const offer = vi.fn(async () => true);
  let handover: McpHandover;
  beforeEach(() => {
    Object.assign(state, { unlocked: true, permissions: 8, window: true, now: 0 });
    offer.mockReset().mockResolvedValue(true);
    handover = new McpHandover({ flow: { offer }, unlocked: () => state.unlocked, hasSignInWindow: () => state.window, now: () => state.now,
      accessToken: async () => `e.${btoa(JSON.stringify({ permissions: state.permissions }))}.s` });
  });

  it('keeps nothing while locked, without the permission or without a sign-in window', async () => {
    for (const [change, status] of [[{ unlocked: false }, 'locked'], [{ unlocked: true, permissions: 0 }, 'unavailable'], [{ permissions: 8, window: false }, 'unavailable']] as const) {
      Object.assign(state, change);
      for (const request of [{ ...base, type: 'status' } as const, ADD, OPEN]) await expect(handover.answer(request)).resolves.toBe(status);
    }
    expect(offer).not.toHaveBeenCalled();
    expect(handover.take()).toBeNull();
  });

  it('only offers an address', async () => {
    await expect(handover.answer({ ...base, type: 'status' })).resolves.toBe('ready');
    await expect(handover.answer(ADD)).resolves.toBe('accepted');
    offer.mockResolvedValue(false);
    await expect(handover.answer(ADD)).resolves.toBe('unavailable');
    expect(offer).toHaveBeenCalledWith({ url: 'https://mcp.example.com/mcp', name: 'Analytics' });
  });

  it('answers the same for every Entry ID and shows it once, for two minutes', async () => {
    await expect(handover.answer(OPEN)).resolves.toBe('accepted');
    expect(handover.take()).toEqual({ vaultId: id(2), entryId: id(3) });
    expect(handover.take()).toBeNull();
    await handover.answer(OPEN);
    state.now = 2 * 60_000;
    expect(handover.take()).toBeNull();
    await handover.answer(OPEN);
    handover.clear();
    expect(handover.take()).toBeNull();
  });
});
