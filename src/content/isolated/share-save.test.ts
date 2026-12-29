// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startShareSaveBridge } from './share-save';
import { SHARE_SAVE_CHANNEL } from '../../shared/messaging/share-save';

const id = '11111111-1111-4111-8111-111111111111';
const requestId = '22222222-2222-4222-8222-222222222222';

afterEach(() => { window.history.replaceState(null, '', '/'); vi.restoreAllMocks(); });

describe('isolated share bridge', () => {
  it('forwards only a valid same-origin top-frame request on a share path', async () => {
    window.history.replaceState(null, '', `/share/${id}`);
    const send = vi.fn(async () => ({ channel: SHARE_SAVE_CHANNEL, type: 'response', requestId, status: 'ready' }));
    const stop = startShareSaveBridge(window, send, async () => true);
    window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin,
      data: { channel: SHARE_SAVE_CHANNEL, type: 'status', requestId } }));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    stop();
  });

  it('answers a passkey status probe and rejects any other entry type in it', async () => {
    window.history.replaceState(null, '', `/share/${id}`);
    const send = vi.fn(async () => ({ channel: SHARE_SAVE_CHANNEL, type: 'response', requestId, status: 'ready' }));
    const stop = startShareSaveBridge(window, send, async () => true);
    const probe = (entryType: string) => window.dispatchEvent(new MessageEvent('message', { source: window,
      origin: window.location.origin, data: { channel: SHARE_SAVE_CHANNEL, type: 'status', requestId, entryType } }));
    probe('credential');
    probe('passkey');
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'status', entryType: 'passkey' }));
    stop();
  });

  it('rejects wrong source, origin, path, and malformed payload', () => {
    window.history.replaceState(null, '', `/share/${id}`);
    const send = vi.fn(async () => undefined);
    const stop = startShareSaveBridge(window, send, async () => true);
    const valid = { channel: SHARE_SAVE_CHANNEL, type: 'status', requestId };
    window.dispatchEvent(new MessageEvent('message', { source: null, origin: window.location.origin, data: valid }));
    window.dispatchEvent(new MessageEvent('message', { source: window, origin: 'https://other.example', data: valid }));
    window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin,
      data: { ...valid, extra: 'not allowed' } }));
    window.history.replaceState(null, '', '/not-a-share');
    window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin, data: valid }));
    expect(send).not.toHaveBeenCalled();
    stop();
  });
  it('does not call a failed prepare unavailable when its worker outcome is unknown', async () => {
    window.history.replaceState(null, '', `/share/${id}`);
    const send = vi.fn(async () => { throw new Error('lost worker response'); });
    const post = vi.spyOn(window, 'postMessage');
    const stop = startShareSaveBridge(window, send, async () => true);
    window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin,
      data: { channel: SHARE_SAVE_CHANNEL, type: 'prepare', requestId, snapshot: {
        schema: 'palladin.entry-share.v1', title: 'Synthetic', entryType: 'key',
        fields: [{ id: 'key.value', label: '', type: 'concealed', value: 'synthetic' }],
      } } }));
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(post).not.toHaveBeenCalled();
    stop();
  });
});

describe('isolated share bridge save window', () => {
  const snapshot = { schema: 'palladin.entry-share.v1', title: 'Synthetic', entryType: 'key',
    fields: [{ id: 'key.value', label: '', type: 'concealed', value: 'synthetic' }] };
  const prepare = () => window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin,
    data: { channel: SHARE_SAVE_CHANNEL, type: 'prepare', requestId, snapshot } }));
  it.each([[true, 'pending'], [false, 'unavailable']] as const)('opens the save window for a pending handoff (opened: %s)', async (opened, status) => {
    window.history.replaceState(null, '', `/share/${id}`);
    const send = vi.fn(async () => ({ channel: SHARE_SAVE_CHANNEL, type: 'response', requestId, status: 'pending' }));
    const openReview = vi.fn(async () => opened);
    const post = vi.spyOn(window, 'postMessage');
    const stop = startShareSaveBridge(window, send, openReview);
    prepare();
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(openReview).toHaveBeenCalledExactlyOnceWith(requestId);
    expect(post).toHaveBeenCalledWith({ channel: SHARE_SAVE_CHANNEL, type: 'response', requestId, status }, window.location.origin);
    stop();
  });
  it('does not reopen the save window when the page reconciles a pending handoff', async () => {
    window.history.replaceState(null, '', `/share/${id}`);
    const send = vi.fn(async () => ({ channel: SHARE_SAVE_CHANNEL, type: 'response', requestId, status: 'pending' }));
    const openReview = vi.fn(async () => false);
    const post = vi.spyOn(window, 'postMessage');
    const stop = startShareSaveBridge(window, send, openReview);
    window.dispatchEvent(new MessageEvent('message', { source: window, origin: window.location.origin,
      data: { channel: SHARE_SAVE_CHANNEL, type: 'reconcile', requestId } }));
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(openReview).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith({ channel: SHARE_SAVE_CHANNEL, type: 'response', requestId, status: 'pending' }, window.location.origin);
    stop();
  });
  it('does not open a window for a handoff the worker refused', async () => {
    window.history.replaceState(null, '', `/share/${id}`);
    const send = vi.fn(async () => ({ channel: SHARE_SAVE_CHANNEL, type: 'response', requestId, status: 'locked' }));
    const openReview = vi.fn(async () => true);
    const post = vi.spyOn(window, 'postMessage');
    const stop = startShareSaveBridge(window, send, openReview);
    prepare();
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(openReview).not.toHaveBeenCalled();
    stop();
  });
});
