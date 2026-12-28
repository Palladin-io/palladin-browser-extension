import { describe, expect, it } from 'vitest';
import { authorizePasskeyScope } from './rp-id';

describe('authorizePasskeyScope', () => {
  it('defaults the rpId to the host and allows a registrable parent', () => {
    expect(authorizePasskeyScope('https://login.example.com/path?q=1', undefined)).toEqual({ origin: 'https://login.example.com', rpId: 'login.example.com' });
    expect(authorizePasskeyScope('https://login.example.com/', 'Example.com')).toEqual({ origin: 'https://login.example.com', rpId: 'example.com' });
    expect(authorizePasskeyScope('https://example.com:8443/', 'example.com')).toEqual({ origin: 'https://example.com:8443', rpId: 'example.com' });
  });

  it.each([
    ['HTTP page', 'http://example.com/', 'example.com'],
    ['foreign domain', 'https://example.com/', 'evil.com'],
    ['look-alike suffix', 'https://notexample.com/', 'example.com'],
    ['child of the host', 'https://example.com/', 'login.example.com'],
    ['public suffix', 'https://example.com/', 'com'],
    ['private public suffix', 'https://tenant.github.io/', 'github.io'],
    ['multi-label public suffix', 'https://shop.example.co.uk/', 'co.uk'],
    ['IP address', 'https://192.168.0.1/', undefined],
    ['credentials in URL', 'https://user:pass@example.com/', undefined],
    ['trailing dot', 'https://example.com/', 'example.com.'],
    ['missing frame URL', undefined, 'example.com'],
    ['extension page', 'chrome-extension://abc/index.html', undefined],
  ])('rejects %s', (_name, url, rpId) => {
    expect(authorizePasskeyScope(url, rpId)).toBeNull();
  });
});
