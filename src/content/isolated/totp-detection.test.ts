// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { detectTotpUris } from './totp-detection';
import { isCapturedTotpUriCandidate } from '@shared/totp-uri';

const uri = 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example';
afterEach(() => document.body.replaceChildren());
describe('TOTP capture detection', () => {
  it('accepts a structurally valid TOTP URI and rejects HOTP, rolling codes, missing secrets and oversized input', () => {
    expect(isCapturedTotpUriCandidate(uri)).toBe(true);
    expect(isCapturedTotpUriCandidate(uri.replace('totp/', 'hotp/'))).toBe(false);
    expect(isCapturedTotpUriCandidate('123456')).toBe(false);
    expect(isCapturedTotpUriCandidate(uri + 'x'.repeat(4096))).toBe(false);
    expect(isCapturedTotpUriCandidate('otpauth://totp/x?issuer=Example')).toBe(false);
    expect(isCapturedTotpUriCandidate('otpauth://totp/x?secret=A&digits=7')).toBe(false);
  });
  it('detects a rendered setup output but not illustrative code snippets', () => {
    document.body.innerHTML = `<output>${uri}</output><pre><code>${uri}</code></pre>`;
    expect(detectTotpUris(document)).toEqual([uri]);
    document.querySelector('output')!.remove();
    expect(detectTotpUris(document)).toEqual([]);
  });
  it('finds visible setup links but skips hidden elements and input values', () => {
    document.body.innerHTML = `<a href="${uri}">Set up</a><a hidden href="${uri}">Hidden</a><input value="${uri}">`;
    expect(detectTotpUris(document)).toEqual([uri]);
  });
});

it('decodes rendered canvas pixels locally and ignores ordinary QR values', async () => {
  const { scanTotpQr } = await import('./totp-detection');
  document.body.innerHTML = '<canvas width="64" height="64"></canvas>';
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = (() => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(64 * 64 * 4) }) })) as unknown as typeof getContext;
  try {
    expect(scanTotpQr(document, () => uri)).toEqual([uri]);
    expect(scanTotpQr(document, () => 'https://example.com')).toEqual([]);
  } finally { HTMLCanvasElement.prototype.getContext = getContext; }
});
