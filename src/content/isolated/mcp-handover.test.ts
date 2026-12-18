// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCP_HANDOVER_CHANNEL } from '../../shared/messaging/mcp-handover';
import { startMcpHandoverBridge } from './mcp-handover';

const requestId = '22222222-2222-4222-8222-222222222222';
const status = { channel: MCP_HANDOVER_CHANNEL, type: 'status', requestId } as const;
const dispatch = (data: unknown, init: MessageEventInit = {}) => window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin, data, ...init }));
let bridge: ReturnType<typeof startMcpHandoverBridge>;
afterEach(() => { bridge.stop(); vi.restoreAllMocks(); });

describe('isolated MCP handover bridge', () => {
  it('forwards a valid request and posts only the answer of the worker, once, to the own origin', () => {
    const send = vi.fn();
    const post = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined);
    bridge = startMcpHandoverBridge(window, send);
    const response = { channel: MCP_HANDOVER_CHANNEL, type: 'response', requestId, status: 'ready' } as const;
    bridge.answer(response);
    expect(post).not.toHaveBeenCalled();
    dispatch(status);
    expect(send).toHaveBeenCalledWith(status);
    expect(post).not.toHaveBeenCalled();
    bridge.answer(response);
    bridge.answer(response);
    expect(post.mock.calls).toEqual([[response, window.location.origin]]);
  });

  it('ignores another window, another origin, extra fields and its own answers', () => {
    const send = vi.fn();
    bridge = startMcpHandoverBridge(window, send);
    dispatch(status, { source: null });
    dispatch(status, { origin: 'https://evil.example' });
    dispatch({ ...status, token: 'x' });
    dispatch({ channel: MCP_HANDOVER_CHANNEL, type: 'response', requestId, status: 'ready' });
    expect(send).not.toHaveBeenCalled();
  });
});
