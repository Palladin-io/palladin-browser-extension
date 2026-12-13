// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const core = vi.hoisted(() => ({ resolve: () => {}, reject: (_error: Error) => {} }));
vi.mock('../shared/crypto/core', () => ({
  initCryptoCore: () => new Promise<void>((resolve, reject) => { core.resolve = resolve; core.reject = reject; }),
}));
vi.mock('./App', () => ({ CaptureFrameApp: () => <p>capture review</p> }));

function harness() {
  const messages: ((message: unknown) => void)[] = [];
  const runtime = { postMessage: vi.fn(), disconnect: vi.fn(), onMessage: { addListener: (fn: (message: unknown) => void) => messages.push(fn) }, onDisconnect: { addListener: vi.fn() } };
  const connect = vi.fn(() => runtime);
  vi.stubGlobal('chrome', { runtime: { connect } });
  const parentPort = { postMessage: vi.fn(), close: vi.fn(), start: vi.fn() };
  const boot = () => window.dispatchEvent(new MessageEvent('message', { source: window.parent,
    data: { channel: 'palladin.inline-capture-review.boot.v1', capability: 'a'.repeat(64), kind: 'login' }, ports: [parentPort as unknown as MessagePort] }));
  return { connect, parentPort, boot, receive: (message: unknown) => messages.forEach(fn => fn(message)) };
}
beforeEach(() => { vi.resetModules(); document.body.innerHTML = '<div id="root"></div>'; });
afterEach(() => { window.dispatchEvent(new Event('pagehide')); vi.unstubAllGlobals(); });

it('accepts the parent boot message while the crypto core is still loading and renders once it is ready', async () => {
  const f = harness();
  await import('./main');
  f.boot();
  expect(f.connect).toHaveBeenCalledOnce();
  f.receive({ type: 'connected', ok: true });
  await Promise.resolve();
  expect(document.body.textContent).toBe('');
  core.resolve();
  await vi.waitFor(() => expect(document.body.textContent).toBe('capture review'));
});

it('fails the review closed when the crypto core cannot load', async () => {
  const f = harness();
  await import('./main');
  f.boot(); f.receive({ type: 'connected', ok: true });
  core.reject(new Error('core unavailable'));
  await vi.waitFor(() => expect(f.parentPort.postMessage).toHaveBeenCalledWith({ type: 'failed' }));
  expect(document.body.textContent).toBe('');
});
