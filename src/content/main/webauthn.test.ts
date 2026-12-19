import { describe, expect, it, vi } from 'vitest';
import type { PasskeyPageRequest, PasskeyPageResult } from '@shared/messaging/passkey';
import { installWebAuthnInterceptor } from './webauthn';

class PublicKeyCredential {}
class AuthenticatorAttestationResponse {}
class AuthenticatorAssertionResponse {}
const bytes = (...values: number[]) => new Uint8Array(values).buffer;

function page(overrides: { top?: unknown; protocol?: string; ready?: boolean } = {}) {
  const nativeCreate = vi.fn(async (_options?: CredentialCreationOptions) => ({ native: 'create' }) as unknown as Credential);
  const nativeGet = vi.fn((_options?: CredentialRequestOptions) => new Promise<Credential | null>(() => undefined));
  const credentials = { create: nativeCreate, get: nativeGet };
  const win = { navigator: { credentials }, location: { protocol: overrides.protocol ?? 'https:' },
    PublicKeyCredential, AuthenticatorAttestationResponse, AuthenticatorAssertionResponse } as unknown as Window & typeof globalThis;
  Object.assign(win, { top: overrides.top ?? win });
  const requests: { requestId: string; request: PasskeyPageRequest }[] = [];
  const cancel = vi.fn();
  let id = 0;
  const settle = installWebAuthnInterceptor(win, { ready: async () => overrides.ready ?? true, request: (requestId, request) => requests.push({ requestId, request }), cancel },
    () => String(++id).padStart(32, '0'));
  return { credentials, nativeCreate, nativeGet, requests, cancel, settle: settle! , installed: settle !== null };
}
const publicKey = { challenge: bytes(1, 2, 3, 4), rp: { name: 'Example', id: 'example.com' }, user: { id: bytes(9, 9), name: 'ada', displayName: 'Ada' },
  pubKeyCredParams: [{ type: 'public-key' as const, alg: -49 }, { type: 'public-key' as const, alg: -7 }] };

describe('installWebAuthnInterceptor', () => {
  it('forwards only WebAuthn request fields and answers with a PublicKeyCredential', async () => {
    const subject = page();
    const pending = subject.credentials.create({ publicKey: { ...publicKey, extensions: { credProps: true } } });
    await vi.waitFor(() => expect(subject.requests).toHaveLength(1));
    expect(subject.requests[0]!.request).toEqual({ kind: 'create', rp: { id: 'example.com', name: 'Example' }, user: { id: 'CQk', name: 'ada', displayName: 'Ada' },
      challenge: 'AQIDBA', algorithms: [-49, -7], excludeCredentials: [] });
    subject.settle(subject.requests[0]!.requestId, { status: 'credential', credential: { kind: 'create', id: 'AAEC', clientDataJSON: 'e30',
      attestationObject: 'oA', authenticatorData: 'AAAA', publicKey: 'MAA', publicKeyAlgorithm: -49 } });
    const credential = await pending as unknown as Record<string, unknown> & { response: Record<string, () => unknown>; toJSON(): unknown; getClientExtensionResults(): unknown };
    expect(credential).toBeInstanceOf(PublicKeyCredential);
    expect(credential.response).toBeInstanceOf(AuthenticatorAttestationResponse);
    expect(credential.id).toBe('AAEC');
    expect(new Uint8Array(credential.rawId as ArrayBuffer)).toEqual(new Uint8Array([0, 1, 2]));
    expect(credential.response.getPublicKeyAlgorithm!()).toBe(-49);
    expect(credential.getClientExtensionResults()).toEqual({ credProps: { rk: true } });
    expect(credential.toJSON()).toMatchObject({ id: 'AAEC', rawId: 'AAEC', type: 'public-key', response: { attestationObject: 'oA', publicKeyAlgorithm: -49 } });
    expect(subject.nativeCreate).not.toHaveBeenCalled();
  });

  it('hands the original call to the browser on fallback', async () => {
    const subject = page();
    const options = { publicKey };
    const pending = subject.credentials.create(options);
    await vi.waitFor(() => expect(subject.requests).toHaveLength(1));
    subject.settle(subject.requests[0]!.requestId, { status: 'fallback' });
    await pending;
    expect(subject.nativeCreate).toHaveBeenCalledWith(options);
  });

  it('lets the browser reject an aborted request with the page reason', async () => {
    const subject = page();
    const controller = new AbortController();
    const options = { publicKey, signal: controller.signal };
    const pending = subject.credentials.create(options);
    await vi.waitFor(() => expect(subject.requests).toHaveLength(1));
    controller.abort();
    await pending;
    expect(subject.cancel).toHaveBeenCalledWith(subject.requests[0]!.requestId);
    expect(subject.nativeCreate).toHaveBeenCalledWith(options);
  });

  it('leaves security-key requests, frames and HTTP pages to the browser', async () => {
    const subject = page();
    await subject.credentials.create({ publicKey: { ...publicKey, authenticatorSelection: { authenticatorAttachment: 'cross-platform' } } });
    expect(subject.requests).toEqual([]);
    expect(page({ top: {} }).installed).toBe(false);
    const unanswered = page({ ready: false });
    await unanswered.credentials.create({ publicKey });
    expect(unanswered.requests).toEqual([]);
    expect(unanswered.nativeCreate).toHaveBeenCalled();
    expect(page({ protocol: 'http:' }).installed).toBe(false);
  });

  it.each([
    ['PRF on registration', 'create', { extensions: { prf: {} } }],
    ['large blob on registration', 'create', { extensions: { largeBlob: { support: 'preferred' } } }],
    ['PRF on sign-in', 'get', { extensions: { prf: { eval: { first: bytes(1) } } } }],
    ['a security-key hint', 'create', { hints: ['security-key'] }],
    ['a hybrid hint', 'get', { hints: ['hybrid', 'client-device'] }],
  ] as const)('hands %s to the browser', async (_name, kind, extra) => {
    const subject = page();
    if (kind === 'create') {
      const options = { publicKey: { ...publicKey, ...extra } } as CredentialCreationOptions;
      await subject.credentials.create(options);
      expect(subject.nativeCreate).toHaveBeenCalledWith(options);
    } else {
      const options = { publicKey: { challenge: bytes(1), ...extra } } as CredentialRequestOptions;
      void subject.credentials.get(options);
      await vi.waitFor(() => expect(subject.nativeGet).toHaveBeenCalledWith(options));
    }
    expect(subject.requests).toEqual([]);
  });

  it('keeps a request whose first hint is this device', async () => {
    const subject = page();
    void subject.credentials.get({ publicKey: { challenge: bytes(1), hints: ['client-device', 'hybrid'] } } as CredentialRequestOptions);
    await vi.waitFor(() => expect(subject.requests).toHaveLength(1));
  });

  it('ends a replaced conditional request and its browser suggestions', async () => {
    const subject = page();
    const pending = subject.credentials.get({ mediation: 'conditional', publicKey: { challenge: bytes(1) } });
    await vi.waitFor(() => expect(subject.nativeGet).toHaveBeenCalled());
    const nativeSignal = subject.nativeGet.mock.calls[0]![0]!.signal!;
    subject.settle(subject.requests[0]!.requestId, { status: 'aborted' });
    await expect(pending).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(nativeSignal.aborted).toBe(true);
  });

  it('rejects a request replaced by a newer one without opening the browser prompt', async () => {
    const subject = page();
    const first = subject.credentials.create({ publicKey });
    await vi.waitFor(() => expect(subject.requests).toHaveLength(1));
    const second = subject.credentials.get({ publicKey: { challenge: bytes(1) } });
    await vi.waitFor(() => expect(subject.requests).toHaveLength(2));
    subject.settle(subject.requests[0]!.requestId, { status: 'aborted' });
    await expect(first).rejects.toMatchObject({ name: 'NotAllowedError' });
    subject.settle(subject.requests[1]!.requestId, { status: 'credential', credential: { kind: 'get', id: 'AAEC', clientDataJSON: 'e30',
      authenticatorData: 'AAAA', signature: 'AAAA', userHandle: null } });
    await expect(second).resolves.toBeInstanceOf(PublicKeyCredential);
    expect(subject.nativeCreate).not.toHaveBeenCalled();
    expect(subject.nativeGet).not.toHaveBeenCalled();
  });

  it('hands requests beyond the bridge limits to the browser', async () => {
    const subject = page();
    const options = { publicKey: { challenge: bytes(1), allowCredentials: Array.from({ length: 65 }, () => ({ type: 'public-key' as const, id: bytes(1, 2) })) } };
    void subject.credentials.get(options);
    await vi.waitFor(() => expect(subject.nativeGet).toHaveBeenCalledWith(options));
    expect(subject.requests).toEqual([]);
  });

  it('rejects an unanswered request after its timeout and withdraws the window', async () => {
    vi.useFakeTimers();
    try {
      const subject = page();
      const pending = subject.credentials.get({ publicKey: { challenge: bytes(1), timeout: 60_000 } });
      const rejected = expect(pending).rejects.toMatchObject({ name: 'NotAllowedError' });
      await vi.waitFor(() => expect(subject.requests).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(60_000);
      await rejected;
      expect(subject.cancel).toHaveBeenCalledWith(subject.requests[0]!.requestId);
      expect(subject.nativeGet).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('races conditional suggestions with the browser and cancels the one not chosen', async () => {
    const ours = page();
    const pending = ours.credentials.get({ mediation: 'conditional', publicKey: { challenge: bytes(1), rpId: 'example.com' } });
    await vi.waitFor(() => expect(ours.nativeGet).toHaveBeenCalled());
    expect(ours.requests[0]!.request).toEqual({ kind: 'get', rpId: 'example.com', challenge: 'AQ', allowCredentials: [], conditional: true });
    const nativeSignal = ours.nativeGet.mock.calls[0]![0]!.signal!;
    ours.settle(ours.requests[0]!.requestId, { status: 'credential', credential: { kind: 'get', id: 'AAEC', clientDataJSON: 'e30',
      authenticatorData: 'AAAA', signature: 'AAAA', userHandle: null } } satisfies PasskeyPageResult);
    const credential = await pending as unknown as { response: object };
    expect(credential.response).toBeInstanceOf(AuthenticatorAssertionResponse);
    expect(nativeSignal.aborted).toBe(true);

    const browser = page();
    const chosen = { native: 'get' } as unknown as Credential;
    browser.nativeGet.mockResolvedValueOnce(chosen);
    await expect(browser.credentials.get({ mediation: 'conditional', publicKey: { challenge: bytes(1) } })).resolves.toBe(chosen);
    expect(browser.cancel).toHaveBeenCalledWith(browser.requests[0]!.requestId);
  });
});
