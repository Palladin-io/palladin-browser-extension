import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const topDocument = vi.hoisted(() => vi.fn<(tabId: number) => string | null>());
vi.mock('../tab-documents', () => ({ browserDocumentIdForTab: topDocument }));

const DOCUMENT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const source = { tabId: 1, frameId: 0, browserDocumentId: 'top', topDocumentId: 'top', documentId: DOCUMENT,
  url: 'https://spa.example.test/callback' };
const live = vi.fn();

describe('live capture document after client-side routing', () => {
  let runtime: typeof import('./document-route-runtime');
  beforeEach(async () => {
    vi.resetModules();
    topDocument.mockReset().mockReturnValue('top');
    live.mockReset().mockResolvedValue({ url: source.url, documentId: DOCUMENT });
    vi.stubGlobal('chrome', { runtime: { id: 'extension' }, tabs: { sendMessage: live } });
    runtime = await import('./document-route-runtime');
    runtime.secretCaptureFrames.register({ id: 'extension', tab: { id: 1 }, frameId: 0, documentId: 'top', url: source.url } as chrome.runtime.MessageSender, 'extension');
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('keeps the same document on the same origin while exact-URL captures stay strict', async () => {
    live.mockResolvedValue({ url: 'https://spa.example.test/workspace/team', documentId: DOCUMENT });
    expect(await runtime.currentCaptureSite(source)).toBe(true);
    expect(await runtime.currentCaptureDocument(source)).toBe(false);
  });

  it.each([
    ['another origin', { url: 'https://other.example.test/callback', documentId: DOCUMENT }],
    ['a downgraded scheme', { url: 'http://spa.example.test/callback', documentId: DOCUMENT }],
    ['another isolated document', { url: source.url, documentId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }],
    ['a malformed answer', null],
  ])('rejects %s', async (_label, answer) => {
    live.mockResolvedValue(answer);
    expect(await runtime.currentCaptureSite(source)).toBe(false);
  });

  it('rejects a document replaced before or while it answers', async () => {
    live.mockImplementation(async () => { topDocument.mockReturnValue('next'); return { url: source.url, documentId: DOCUMENT }; });
    expect(await runtime.currentCaptureSite(source)).toBe(false);
    live.mockClear();
    expect(await runtime.currentCaptureSite(source)).toBe(false);
    expect(live).not.toHaveBeenCalled();
  });
});
