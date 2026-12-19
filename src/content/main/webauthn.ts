import { passkeyPageRequest, type PasskeyCredential, type PasskeyPageRequest, type PasskeyPageResult } from '@shared/messaging/passkey';

/**
 * Page-world WebAuthn interceptor. It runs in the page's JavaScript context and sees only what the
 * page passes to `navigator.credentials`: it forwards the request fields, and the extension answers
 * with a credential or hands the call back to the browser's own implementation. It never chooses an
 * origin, never sees a key, and a page that tampers with it can affect only its own requests.
 */
export interface PasskeyBridge {
  /** Resolves false when the extension does not answer the handshake in time. */
  ready(): Promise<boolean>;
  request(requestId: string, request: PasskeyPageRequest): void;
  cancel(requestId: string): void;
}

type PageWindow = Window & typeof globalThis;
type Outcome = PasskeyPageResult | { readonly status: 'timeout' };
interface Pending { readonly promise: Promise<Outcome>; cancel(): void }
// WebAuthn's recommended range for a request timeout; a conditional request has none.
const deadline = (timeout: number | undefined) => Math.min(Math.max(Number.isFinite(timeout) ? timeout! : 300_000, 30_000), 600_000);
const timedOut = () => new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError');

/** Requests Palladin cannot fully honour go to the browser: a security key or phone, or extensions such as PRF. */
function browserOnly(options: { extensions?: AuthenticationExtensionsClientInputs; hints?: readonly string[] }): boolean {
  const extensions = options.extensions ?? {};
  // A passkey made without PRF or large blob would look usable but break the site's own use of it.
  if ('prf' in extensions || 'largeBlob' in extensions) return true;
  const hints = [...options.hints ?? []];
  return hints.length > 0 && hints[0] !== 'client-device' && (hints.includes('security-key') || hints.includes('hybrid'));
}

export function installWebAuthnInterceptor(win: PageWindow, bridge: PasskeyBridge, newId: () => string): ((requestId: string, result: PasskeyPageResult) => void) | null {
  const container = win.navigator.credentials;
  if (!container || win.top !== win || win.location.protocol !== 'https:' || typeof container.get !== 'function') return null;
  const nativeCreate = container.create.bind(container);
  const nativeGet = container.get.bind(container);
  const waiting = new Map<string, (result: Outcome) => void>();

  function ask(request: PasskeyPageRequest, signal: AbortSignal | undefined, timeoutMs?: number): Pending {
    const id = newId();
    let finish!: (result: Outcome) => void;
    const promise = new Promise<Outcome>(resolve => {
      // An aborted page signal hands the call back; the browser then rejects with the page's own reason.
      const abort = () => { bridge.cancel(id); finish({ status: 'fallback' }); };
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => { bridge.cancel(id); finish({ status: 'timeout' }); }, timeoutMs);
      finish = result => { if (!waiting.delete(id)) return; clearTimeout(timer); signal?.removeEventListener('abort', abort); resolve(result); };
      waiting.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
    });
    bridge.request(id, request);
    return { promise, cancel: () => { if (waiting.has(id)) { bridge.cancel(id); finish({ status: 'fallback' }); } } };
  }

  async function create(options?: CredentialCreationOptions): Promise<Credential | null> {
    const request = options?.publicKey && await bridge.ready() && !options.signal?.aborted ? createRequest(options.publicKey) : null;
    if (!request) return nativeCreate(options);
    const result = await ask(request, options!.signal, deadline(options!.publicKey!.timeout)).promise;
    if (result.status === 'timeout' || result.status === 'aborted') throw timedOut();
    if (result.status !== 'credential' || result.credential.kind !== 'create') return nativeCreate(options);
    return registrationCredential(win, result.credential, options!.publicKey!.extensions?.credProps === true);
  }

  async function get(options?: CredentialRequestOptions): Promise<Credential | null> {
    const mediation = options?.mediation;
    const conditional = mediation === 'conditional';
    const request = options?.publicKey && (conditional || mediation === undefined || mediation === 'optional' || mediation === 'required')
      && await bridge.ready() && !options.signal?.aborted ? getRequest(options.publicKey, conditional) : null;
    if (!request) return nativeGet(options);
    if (!conditional) {
      const result = await ask(request, options!.signal, deadline(options!.publicKey!.timeout)).promise;
      if (result.status === 'timeout' || result.status === 'aborted') throw timedOut();
      return result.status === 'credential' && result.credential.kind === 'get' ? assertionCredential(win, result.credential) : nativeGet(options);
    }
    // Field suggestions: Palladin's and the browser's run side by side; the first choice cancels the other.
    const ours = ask(request, options!.signal);
    const ownAbort = new AbortController();
    const signal = options!.signal ? anySignal([options!.signal, ownAbort.signal]) : ownAbort.signal;
    const native = nativeGet({ ...options, signal });
    return new Promise<Credential | null>((resolve, reject) => {
      let done = false;
      void ours.promise.then(result => {
        if (done) return;
        // A newer call replaced this one: neither Palladin nor the browser may still answer it.
        if (result.status === 'aborted') { done = true; ownAbort.abort(); reject(timedOut()); return; }
        if (result.status !== 'credential' || result.credential.kind !== 'get') return;
        done = true;
        ownAbort.abort();
        resolve(assertionCredential(win, result.credential));
      });
      native.then(credential => { if (!done) { done = true; ours.cancel(); resolve(credential); } },
        (error: unknown) => { if (!done) { done = true; ours.cancel(); reject(error); } });
    });
  }

  Object.defineProperty(container, 'create', { configurable: true, writable: true, value: create });
  Object.defineProperty(container, 'get', { configurable: true, writable: true, value: get });
  return (requestId, result) => waiting.get(requestId)?.(result);
}

/** A request outside the bridge limits goes straight to the browser instead of waiting for an answer that cannot come. */
function bridgeable(request: PasskeyPageRequest): PasskeyPageRequest | null {
  return passkeyPageRequest.safeParse(request).success ? request : null;
}

function createRequest(options: PublicKeyCredentialCreationOptions): PasskeyPageRequest | null {
  try {
    // A request for a security key or phone goes straight to the browser.
    if (options.authenticatorSelection?.authenticatorAttachment === 'cross-platform' || browserOnly(options)) return null;
    return bridgeable({
      kind: 'create',
      rp: { ...(options.rp.id === undefined ? {} : { id: String(options.rp.id) }), name: String(options.rp.name ?? '') },
      user: { id: base64Url(options.user.id), name: String(options.user.name ?? ''), displayName: String(options.user.displayName ?? '') },
      challenge: base64Url(options.challenge),
      algorithms: [...options.pubKeyCredParams ?? []].filter(item => item.type === 'public-key').map(item => Number(item.alg)),
      excludeCredentials: [...options.excludeCredentials ?? []].filter(item => item.type === 'public-key').map(item => base64Url(item.id)),
    });
  } catch { return null; }
}

function getRequest(options: PublicKeyCredentialRequestOptions, conditional: boolean): PasskeyPageRequest | null {
  try {
    if (browserOnly(options)) return null;
    return bridgeable({
      kind: 'get',
      ...(options.rpId === undefined ? {} : { rpId: String(options.rpId) }),
      challenge: base64Url(options.challenge),
      allowCredentials: [...options.allowCredentials ?? []].filter(item => item.type === 'public-key').map(item => base64Url(item.id)),
      conditional,
    });
  } catch { return null; }
}

function registrationCredential(win: PageWindow, value: Extract<PasskeyCredential, { kind: 'create' }>, credProps: boolean): Credential {
  const transports = ['internal'];
  const extensions = credProps ? { credProps: { rk: true } } : {};
  const response = withPrototype(win.AuthenticatorAttestationResponse?.prototype, {
    clientDataJSON: bytes(value.clientDataJSON),
    attestationObject: bytes(value.attestationObject),
    getAuthenticatorData: () => bytes(value.authenticatorData),
    getPublicKey: () => bytes(value.publicKey),
    getPublicKeyAlgorithm: () => value.publicKeyAlgorithm,
    getTransports: () => [...transports],
  });
  return credential(win, value.id, response, extensions, { clientDataJSON: value.clientDataJSON, authenticatorData: value.authenticatorData,
    transports, publicKey: value.publicKey, publicKeyAlgorithm: value.publicKeyAlgorithm, attestationObject: value.attestationObject });
}

function assertionCredential(win: PageWindow, value: Extract<PasskeyCredential, { kind: 'get' }>): Credential {
  const response = withPrototype(win.AuthenticatorAssertionResponse?.prototype, {
    clientDataJSON: bytes(value.clientDataJSON),
    authenticatorData: bytes(value.authenticatorData),
    signature: bytes(value.signature),
    userHandle: value.userHandle === null ? null : bytes(value.userHandle),
  });
  return credential(win, value.id, response, {}, { clientDataJSON: value.clientDataJSON, authenticatorData: value.authenticatorData,
    signature: value.signature, ...(value.userHandle === null ? {} : { userHandle: value.userHandle }) });
}

/** The full PublicKeyCredential shape, including `toJSON()`, so sites that check either form work. */
function credential(win: PageWindow, id: string, response: object, extensions: object, responseJson: object): Credential {
  return withPrototype(win.PublicKeyCredential?.prototype, {
    id, rawId: bytes(id), type: 'public-key', authenticatorAttachment: 'platform', response,
    getClientExtensionResults: () => structuredClone(extensions),
    toJSON: () => ({ id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform',
      clientExtensionResults: structuredClone(extensions), response: structuredClone(responseJson) }),
  }) as unknown as Credential;
}

/** Own data properties shadow the prototype's native accessors, so `instanceof` checks still pass. */
function withPrototype<T extends object>(prototype: object | undefined, fields: T): T {
  const target = Object.create(prototype ?? Object.prototype) as T;
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(target, key, { value, enumerable: true });
  return target;
}

function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const controller = new AbortController();
  for (const signal of signals) signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  return controller.signal;
}

function base64Url(source: BufferSource): string {
  const view = source instanceof ArrayBuffer ? new Uint8Array(source)
    : ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : null;
  if (view === null) throw new TypeError('BufferSource required');
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function bytes(value: string): ArrayBuffer {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) out[index] = binary.charCodeAt(index);
  return out.buffer;
}
