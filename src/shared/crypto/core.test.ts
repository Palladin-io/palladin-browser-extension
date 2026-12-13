import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadGate(init: () => Promise<void>) {
  vi.resetModules();
  vi.doMock('@palladin/crypto', () => ({ init }));
  return import('./core');
}

afterEach(() => { vi.doUnmock('@palladin/crypto'); vi.resetModules(); });

describe('crypto core gate', () => {
  it('holds worker events until the core loads and keeps their order', async () => {
    let finish!: () => void;
    const gate = await loadGate(() => new Promise<void>(resolve => { finish = resolve; }));
    const seen: number[] = [];
    const listener = gate.deferUntilCryptoCore((value: number) => { seen.push(value); });
    void gate.initCryptoCore();
    listener(1); listener(2);
    expect(seen).toEqual([]);
    finish();
    await gate.initCryptoCore();
    listener(3);
    expect(seen).toEqual([1, 2, 3]);
    expect(gate.isCryptoCoreReady()).toBe(true);
  });

  it('keeps a runtime response channel open while loading and answers afterwards', async () => {
    let finish!: () => void;
    const gate = await loadGate(() => new Promise<void>(resolve => { finish = resolve; }));
    const respond = vi.fn();
    const listener = gate.runtimeMessageAfterCryptoCore((message, _sender, reply) => { reply(message); return false; });
    expect(listener('ping', {}, respond)).toBe(true);
    expect(respond).not.toHaveBeenCalled();
    finish();
    await gate.initCryptoCore();
    expect(respond).toHaveBeenCalledWith('ping');
    expect(listener('pong', {}, respond)).toBe(false);
  });

  it('drops held events when the core cannot load and retries on the next request', async () => {
    const init = vi.fn().mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce(undefined);
    const gate = await loadGate(init);
    const listener = vi.fn();
    gate.deferUntilCryptoCore(listener)();
    await expect(gate.initCryptoCore()).rejects.toThrow('missing');
    expect(listener).not.toHaveBeenCalled();
    await gate.initCryptoCore();
    expect(gate.isCryptoCoreReady()).toBe(true);
  });
});
