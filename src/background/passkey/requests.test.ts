import { fromBase64Url, type currentVaultPlaintext } from '@palladin/crypto';
import { describe, expect, it, vi } from 'vitest';
import type { PasskeyPageRequest, PasskeyPageResult } from '@shared/messaging/passkey';
import type { SessionStatus } from '../session/types';
import { ENTRY_TYPE_CREDENTIAL, ENTRY_TYPE_PASSKEY, type EntryMetadata } from '../vault/entry-metadata';
import { PasskeyRequests, type PasskeySource } from './requests';

type MemberSecretV1 = currentVaultPlaintext.MemberSecretV1;
const requestId = 'a'.repeat(32);
const source: PasskeySource = { tabId: 7, frameId: 0, browserDocumentId: 'browser-doc', documentId: 'c'.repeat(32), url: 'https://login.example.com/sign-up' };
const challenge = 'AAECAwQFBgcICQoLDA0ODw';
const create = (overrides: Partial<Extract<PasskeyPageRequest, { kind: 'create' }>> = {}): PasskeyPageRequest => ({
  kind: 'create', rp: { id: 'example.com', name: 'Example' }, user: { id: 'dXNlci0x', name: 'ada@example.com', displayName: 'Ada' },
  challenge, algorithms: [-7], excludeCredentials: [], ...overrides,
});
const get = (overrides: Partial<Extract<PasskeyPageRequest, { kind: 'get' }>> = {}): PasskeyPageRequest => ({
  kind: 'get', rpId: 'example.com', challenge, allowCredentials: [], conditional: false, ...overrides,
});

function setup(options: { status?: SessionStatus; saveFails?: boolean } = {}) {
  const secrets = new Map<string, MemberSecretV1>();
  const metadata: EntryMetadata[] = [
    { id: 'login', vaultId: 'work', vaultName: 'Work', name: 'Example login', type: ENTRY_TYPE_CREDENTIAL, username: 'Ada@example.com', urlDomain: 'login.example.com', updatedAt: '2026-12-01T00:00:00Z' },
  ];
  const settled: { requestId: string; result: PasskeyPageResult }[] = [];
  let status: SessionStatus = options.status ?? 'unlocked';
  const deps = {
    now: () => Date.parse('2026-12-18T10:00:00Z'),
    status: async () => status,
    metadata: async () => metadata,
    reveal: vi.fn(async (vaultId: string, entryId: string) => secrets.get(`${vaultId}/${entryId}`)!),
    vaults: async () => [{ id: 'personal', name: 'Personal', isDefault: true }, { id: 'work', name: 'Work', isDefault: false }],
    save: vi.fn(async (secret: MemberSecretV1, vaultId: string, assertCurrent: () => Promise<void>) => {
      if (options.saveFails) return null;
      await assertCurrent();
      const entryId = `passkey-${secrets.size}`;
      secrets.set(`${vaultId}/${entryId}`, secret);
      metadata.push({ id: entryId, vaultId, vaultName: vaultId, name: secret.memberLabel, type: ENTRY_TYPE_PASSKEY,
        username: secret.entryType === 'passkey' ? secret.content.username : '', urlDomain: secret.entryType === 'passkey' ? secret.content.rpId : '', updatedAt: '2026-12-18T10:00:00Z' });
      return { vaultId, entryId };
    }),
    current: vi.fn(async () => true),
    settle: vi.fn(async (_source: PasskeySource, id: string, result: PasskeyPageResult) => { settled.push({ requestId: id, result }); }),
  };
  return { requests: new PasskeyRequests(deps), deps, settled, metadata, lock: () => { status = 'locked'; } };
}

async function register(subject: ReturnType<typeof setup>, request = create()) {
  expect(await subject.requests.begin(source, requestId, request)).toEqual({ status: 'review' });
  return subject.requests.save(source, requestId, 'personal', async () => true);
}

describe('PasskeyRequests registration', () => {
  it('answers the page only after the Entry is stored, with client data from the browser origin', async () => {
    const subject = setup();
    subject.deps.save.mockImplementationOnce(async () => {
      expect(subject.settled).toHaveLength(0);
      return { vaultId: 'personal', entryId: 'stored' };
    });
    expect(await register(subject)).toEqual({ status: 'saved', vaultId: 'personal', entryId: 'stored' });
    const [saved] = subject.settled;
    expect(saved?.result.status).toBe('credential');
    if (saved?.result.status !== 'credential' || saved.result.credential.kind !== 'create') throw new Error('credential expected');
    const clientData = JSON.parse(new TextDecoder().decode(fromBase64Url(saved.result.credential.clientDataJSON)));
    expect(clientData).toEqual({ type: 'webauthn.create', challenge, origin: 'https://login.example.com', crossOrigin: false });
    expect(JSON.stringify(saved.result)).not.toContain('privateKey');
    const secret = subject.deps.save.mock.calls[0]![0];
    expect(secret).toMatchObject({ entryType: 'passkey', memberLabel: 'Example', content: { rpId: 'example.com', username: 'ada@example.com', algorithm: -7 } });
  });

  it('prefers ML-DSA-65 when the site accepts it', async () => {
    const subject = setup();
    await register(subject, create({ algorithms: [-7, -49] }));
    const result = subject.settled[0]!.result;
    expect(result.status === 'credential' && result.credential.kind === 'create' && result.credential.publicKeyAlgorithm).toBe(-49);
  });

  it('does not register the passkey at the site when the save fails', async () => {
    const subject = setup({ saveFails: true });
    expect(await register(subject)).toEqual({ status: 'failed' });
    expect(subject.settled).toEqual([]);
    expect(await subject.requests.end(source, requestId)).toEqual({ status: 'fallback' });
  });

  it('does not write or answer when the capture authorization ends during preparation', async () => {
    const subject = setup();
    await subject.requests.begin(source, requestId, create());
    let checks = 0;
    expect(await subject.requests.save(source, requestId, 'personal', async () => ++checks === 1)).toEqual({ status: 'failed' });
    expect(checks).toBe(2);
    expect(subject.metadata.some(entry => entry.type === ENTRY_TYPE_PASSKEY)).toBe(false);
    expect(subject.settled).toEqual([]);
  });

  it('defaults to the Vault of the account login and reports an existing passkey as a duplicate', async () => {
    const subject = setup();
    await subject.requests.begin(source, requestId, create());
    expect(await subject.requests.review(source, requestId)).toMatchObject({ status: 'passkey',
      review: { rpId: 'example.com', account: 'ada@example.com', defaultVaultId: 'work', login: { vaultName: 'Work' } } });
    await subject.requests.save(source, requestId, 'personal', async () => true);

    const next = 'b'.repeat(32);
    await subject.requests.begin(source, next, create());
    const review = await subject.requests.review(source, next);
    expect(review).toMatchObject({ status: 'passkey', review: { duplicate: { name: 'Example' } } });
    expect(await subject.requests.save(source, next, 'personal', async () => true)).toEqual({ status: 'failed' });
    expect(subject.deps.save).toHaveBeenCalledTimes(1);
  });

  it('returns the stored credential when the page stops waiting during the save', async () => {
    const subject = setup();
    await subject.requests.begin(source, requestId, create());
    let release!: () => void;
    subject.deps.save.mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); return { vaultId: 'personal', entryId: 'stored' }; });
    const saving = subject.requests.save(source, requestId, 'personal', async () => true);
    await vi.waitFor(() => expect(subject.deps.save).toHaveBeenCalled());
    const ended = subject.requests.end(source, requestId);
    release();
    expect((await ended).status).toBe('credential');
    expect((await saving).status).toBe('saved');
  });

  it('hands the request to the browser on "use another device"', async () => {
    const subject = setup();
    await subject.requests.begin(source, requestId, create());
    expect(await subject.requests.anotherDevice(source, requestId)).toEqual({ status: 'dismissed' });
    expect(subject.settled).toEqual([{ requestId, result: { status: 'fallback' } }]);
    expect(subject.requests.matchesCreate(requestId, source)).toBe(false);
  });
});

describe('PasskeyRequests sign-in', () => {
  async function withPasskey() {
    const subject = setup();
    await register(subject, create({ algorithms: [] }));
    return subject;
  }

  it('lists only passkeys for the rpId and signs with a verifiable ES256 assertion', async () => {
    const subject = await withPasskey();
    const publicKey = subject.settled[0]!.result;
    if (publicKey.status !== 'credential' || publicKey.credential.kind !== 'create') throw new Error('credential expected');
    const begun = await subject.requests.begin(source, requestId, get());
    if (begun.status !== 'choices') throw new Error('choices expected');
    expect(begun.choices).toEqual([expect.objectContaining({ name: 'Example', account: 'ada@example.com', vaultName: 'personal' })]);
    const signed = await subject.requests.sign(source, requestId, begun.choices[0]!.vaultId, begun.choices[0]!.entryId);
    if (signed.status !== 'credential' || signed.credential.kind !== 'get') throw new Error('assertion expected');
    const clientData = fromBase64Url(signed.credential.clientDataJSON);
    expect(JSON.parse(new TextDecoder().decode(clientData))).toEqual({ type: 'webauthn.get', challenge, origin: 'https://login.example.com', crossOrigin: false });
    expect(signed.credential.userHandle).toBe('dXNlci0x');
    const authenticatorData = fromBase64Url(signed.credential.authenticatorData);
    expect(authenticatorData[32]! & 0x05).toBe(0x05);
    const key = await crypto.subtle.importKey('spki', buffer(fromBase64Url(publicKey.credential.publicKey)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer(clientData)));
    const signedData = new Uint8Array([...authenticatorData, ...digest]);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, buffer(derToRaw(fromBase64Url(signed.credential.signature))), signedData)).toBe(true);
  });

  it('hands the request to the browser when no passkey matches, including allowCredentials', async () => {
    const subject = await withPasskey();
    expect(await subject.requests.begin(source, requestId, get({ rpId: 'login.example.com' }))).toEqual({ status: 'fallback' });
    expect(await subject.requests.begin(source, requestId, get({ allowCredentials: ['AAAAAAAAAAAAAAAAAAAAAA'] }))).toEqual({ status: 'fallback' });
  });

  it.each([
    ['an HTTP page', { ...source, url: 'http://login.example.com/' }, get()],
    ['a foreign rpId', source, get({ rpId: 'evil.com' })],
    ['a public suffix rpId', source, get({ rpId: 'com' })],
    ['a child frame', { ...source, frameId: 3 }, get()],
  ])('never offers a passkey to %s', async (_name, from, request) => {
    const subject = await withPasskey();
    expect(await subject.requests.begin(from, requestId, request)).toEqual({ status: 'fallback' });
    expect(subject.requests.suggestions(from)).toEqual([]);
  });

  it('never lets an older initialization replace a newer request', async () => {
    const subject = await withPasskey();
    let release!: () => void;
    const metadata = subject.deps.metadata;
    Object.assign(subject.deps, { metadata: async () => { await new Promise<void>(resolve => { release = resolve; }); return metadata(); } });
    const requests = new PasskeyRequests(subject.deps);
    const older = requests.begin(source, requestId, get());
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const releaseOlder = release;
    const next = 'b'.repeat(32);
    Object.assign(subject.deps, { metadata });
    const newer = await requests.begin(source, next, get());
    releaseOlder();
    expect(await older).toEqual({ status: 'fallback' });
    if (newer.status !== 'choices') throw new Error('choices expected');
    expect((await requests.sign(source, next, newer.choices[0]!.vaultId, newer.choices[0]!.entryId)).status).toBe('credential');
  });

  it('does not let a replaced signing operation remove the newer request', async () => {
    const subject = await withPasskey();
    const begun = await subject.requests.begin(source, requestId, get());
    if (begun.status !== 'choices') throw new Error('choices expected');
    const { vaultId, entryId } = begun.choices[0]!;
    let release!: (value: boolean) => void;
    subject.deps.current.mockResolvedValueOnce(true).mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve; }));
    const older = subject.requests.sign(source, requestId, vaultId, entryId);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const next = 'b'.repeat(32);
    const newer = await subject.requests.begin(source, next, get());
    release(true);
    expect(await older).toEqual({ status: 'failed' });
    if (newer.status !== 'choices') throw new Error('choices expected');
    expect((await subject.requests.sign(source, next, vaultId, entryId)).status).toBe('credential');
  });

  it('asks to unlock when the Vault is locked', async () => {
    const subject = await withPasskey();
    subject.lock();
    expect(await subject.requests.begin(source, requestId, get())).toEqual({ status: 'locked' });
    expect(await subject.requests.begin(source, requestId, create())).toEqual({ status: 'locked' });
  });

  it('refuses to sign for another document, a passkey not offered or after lock', async () => {
    const subject = await withPasskey();
    const begun = await subject.requests.begin(source, requestId, get());
    if (begun.status !== 'choices') throw new Error('choices expected');
    const { vaultId, entryId } = begun.choices[0]!;
    expect(await subject.requests.sign({ ...source, browserDocumentId: 'other-doc' }, requestId, vaultId, entryId)).toEqual({ status: 'failed' });
    expect(await subject.requests.sign({ ...source, documentId: 'd'.repeat(32) }, requestId, vaultId, entryId)).toEqual({ status: 'failed' });
    expect(await subject.requests.sign({ ...source, url: 'https://evil.com/' }, requestId, vaultId, entryId)).toEqual({ status: 'failed' });
    expect(await subject.requests.sign(source, 'f'.repeat(32), vaultId, entryId)).toEqual({ status: 'failed' });
    expect(await subject.requests.sign(source, requestId, 'work', 'login')).toEqual({ status: 'failed' });
    subject.lock();
    expect(await subject.requests.sign(source, requestId, vaultId, entryId)).toEqual({ status: 'failed' });
  });

  it('keeps a conditional request usable while the page waits, unlike a modal one past the longest page deadline', async () => {
    let now = Date.parse('2026-12-18T10:00:00Z');
    const subject = await withPasskey();
    Object.assign(subject.deps, { now: () => now });
    const requests = new PasskeyRequests(subject.deps);
    const conditional = await requests.begin(source, requestId, get({ conditional: true }));
    if (conditional.status !== 'choices') throw new Error('choices expected');
    now += 60 * 60_000;
    expect(await requests.signSuggestion(source, conditional.choices[0]!.vaultId, conditional.choices[0]!.entryId)).toBe(true);
    const modal = await requests.begin(source, requestId, get());
    if (modal.status !== 'choices') throw new Error('choices expected');
    now += 11 * 60_000;
    expect(await requests.sign(source, requestId, modal.choices[0]!.vaultId, modal.choices[0]!.entryId)).toEqual({ status: 'failed' });
  });

  it('offers a conditional request only in the field suggestions of its own document', async () => {
    const subject = await withPasskey();
    const begun = await subject.requests.begin(source, requestId, get({ conditional: true }));
    if (begun.status !== 'choices') throw new Error('choices expected');
    expect(subject.requests.suggestions(source)).toEqual([expect.objectContaining({ kind: 'passkey', match: 'exact', urlDomain: 'example.com' })]);
    expect(subject.requests.suggestions({ ...source, browserDocumentId: 'other-doc' })).toEqual([]);
    const { vaultId, entryId } = begun.choices[0]!;
    expect(await subject.requests.signSuggestion(source, vaultId, entryId)).toBe(true);
    expect(subject.settled.at(-1)).toMatchObject({ requestId, result: { status: 'credential', credential: { kind: 'get' } } });
    expect(subject.requests.suggestions(source)).toEqual([]);
  });
});

const buffer = (bytes: Uint8Array) => bytes as Uint8Array<ArrayBuffer>;

/** WebCrypto verifies ECDSA as r || s; WebAuthn carries DER. */
function derToRaw(der: Uint8Array): Uint8Array {
  const out = new Uint8Array(64);
  let offset = 2;
  for (const target of [0, 32]) {
    const length = der[offset + 1]!;
    const value = der.slice(offset + 2, offset + 2 + length);
    const trimmed = value[0] === 0 ? value.slice(1) : value;
    out.set(trimmed, target + 32 - trimmed.length);
    offset += 2 + length;
  }
  return out;
}

describe('PasskeyRequests agent sign-in', () => {
  const documentId = source.documentId;
  const assertion = { credentialId: 'AAAAAAAAAAAAAAAAAAAAAA', authenticatorData: 'AAAA', signature: 'AAAA', userHandle: null };

  it('hands the first explicit request of the armed document to the Agent, even while locked', async () => {
    const subject = setup({ status: 'locked' });
    const arm = subject.requests.armAgent(source.tabId, documentId, 'example.com');
    expect(await subject.requests.begin(source, requestId, get())).toEqual({ status: 'agent' });
    const request = await arm.request;
    if (request.outcome !== 'request') throw new Error('request expected');
    expect(request).toMatchObject({ requestId, origin: 'https://login.example.com', rpId: 'example.com', allowCredentials: [] });
    expect(JSON.parse(new TextDecoder().decode(fromBase64Url(request.clientDataJSON))))
      .toEqual({ type: 'webauthn.get', challenge, origin: 'https://login.example.com', crossOrigin: false });
    // Only the first request: the next one is the member's again.
    expect(await subject.requests.begin(source, 'b'.repeat(32), get())).toEqual({ status: 'locked' });
    expect(await subject.requests.answerAgent(source.tabId, requestId, assertion)).toBe(true);
    expect(subject.settled).toEqual([{ requestId, result: { status: 'credential', credential: {
      kind: 'get', id: assertion.credentialId, clientDataJSON: request.clientDataJSON, authenticatorData: 'AAAA', signature: 'AAAA', userHandle: null } } }]);
    expect(await subject.requests.answerAgent(source.tabId, requestId, assertion)).toBe(false);
  });

  it.each([
    ['another document', { ...source, documentId: 'e'.repeat(32) }, get(), 'navigated'],
    ['another rpId', source, get({ rpId: 'login.example.com' }), 'navigated'],
    ['a document the browser no longer shows', source, get(), 'navigated'],
  ] as const)('ends the arm for %s without reaching the Agent', async (name, from, request, outcome) => {
    const subject = setup();
    if (name === 'a document the browser no longer shows') vi.mocked(subject.deps.current).mockResolvedValue(false);
    const arm = subject.requests.armAgent(source.tabId, documentId, 'example.com');
    expect(await subject.requests.begin(from, requestId, request)).not.toEqual({ status: 'agent' });
    expect(await arm.request).toEqual({ outcome });
  });

  it('ignores conditional requests and ends on navigation or timeout', async () => {
    vi.useFakeTimers();
    try {
      const subject = setup();
      const arm = subject.requests.armAgent(source.tabId, documentId, 'example.com');
      expect(await subject.requests.begin(source, requestId, get({ conditional: true }))).not.toEqual({ status: 'agent' });
      subject.requests.navigated(source.tabId);
      expect(await arm.request).toEqual({ outcome: 'navigated' });
      const late = subject.requests.armAgent(source.tabId, documentId, 'example.com');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await late.request).toEqual({ outcome: 'timeout' });
    } finally { vi.useRealTimers(); }
  });

  it('leaves the request to the member when the operation closes during the document probe', async () => {
    const subject = setup({ status: 'locked' });
    let probe!: (current: boolean) => void;
    vi.mocked(subject.deps.current).mockImplementationOnce(() => new Promise<boolean>(resolve => { probe = resolve; }));
    const arm = subject.requests.armAgent(source.tabId, documentId, 'example.com');
    const begun = subject.requests.begin(source, requestId, get());
    await vi.waitFor(() => expect(probe).toBeDefined());
    arm.disarm();
    probe(true);
    expect(await begun).toEqual({ status: 'locked' });
    expect(await arm.request).toEqual({ outcome: 'timeout' });
    expect(await subject.requests.answerAgent(source.tabId, requestId, null)).toBe(false);
  });

  it('refuses the page without the browser prompt when the Agent cannot sign', async () => {
    const subject = setup();
    void subject.requests.armAgent(source.tabId, documentId, 'example.com');
    await subject.requests.begin(source, requestId, get());
    expect(await subject.requests.answerAgent(source.tabId, 'f'.repeat(32), assertion)).toBe(false);
    expect(await subject.requests.answerAgent(source.tabId, requestId, null)).toBe(false);
    expect(subject.settled).toEqual([{ requestId, result: { status: 'aborted' } }]);
  });
});
