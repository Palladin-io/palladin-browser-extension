// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';

// Content scripts never initialize the crypto core; any import of it here must fail the test.
vi.mock('@palladin/crypto', () => { throw new Error('content scripts must not load the crypto core'); });

it('detects a rendered TOTP setup and reports its URI without the crypto core', async () => {
  const { startTotpCapture } = await import('./totp-capture');
  const uri = 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example';
  document.body.innerHTML = `<a href="${uri}">Set up</a><img alt="">`;
  const send = vi.fn(async () => ({ status: 'accepted', id: 'candidate' }));
  const capture = startTotpCapture(document, 'document', { send, notice: { show: vi.fn(), hide: vi.fn(), stop: vi.fn() } });
  try {
    expect(await capture.scan()).toBe('found');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'observe', uri }));
    expect(capture.currentUri()).toBe(uri);
  } finally {
    capture.stop();
  }
});
