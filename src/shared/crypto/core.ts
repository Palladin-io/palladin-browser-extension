import { init, type SecretKeyHandle } from '@palladin/crypto';

let ready = false;
let loading: Promise<void> | null = null;

/** Loads the packaged Rust core (`.wasm` bundled with the extension, never fetched remotely). */
export function initCryptoCore(): Promise<void> {
  loading ??= init().then(() => { ready = true; }, error => { loading = null; throw error; });
  return loading;
}

export function isCryptoCoreReady(): boolean {
  return ready;
}

/**
 * MV3 workers cannot await at top level, and the event that wakes the worker is dispatched
 * before the core finishes loading. Synchronous core APIs throw until then, so event handlers
 * run only after the core is ready; queued events keep their arrival order.
 */
export function deferUntilCryptoCore<A extends unknown[]>(listener: (...args: A) => unknown): (...args: A) => void {
  return (...args) => {
    if (ready) { listener(...args); return; }
    void initCryptoCore().then(() => { listener(...args); }, () => undefined);
  };
}

type RuntimeMessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];

/** Keeps the response channel open while the core loads; the wrapped listener decides afterwards. */
export function runtimeMessageAfterCryptoCore(listener: RuntimeMessageListener): RuntimeMessageListener {
  return (message, sender, respond) => {
    if (ready) return listener(message, sender, respond);
    void initCryptoCore().then(() => { listener(message, sender, respond); }, () => undefined);
    return true;
  };
}

/**
 * Frees a session key handle. Session ownership can pass between owners, so a handle another
 * owner already freed (the core rejects a second free) is not an error on lock or cleanup.
 */
export function releaseKey(key: SecretKeyHandle | null | undefined): void {
  if (!key) return;
  try { key.free(); } catch { /* already freed */ }
}
