import { isSameCredentialHost } from '@palladin/crypto';
import { describe, expect, it } from 'vitest';
import { matchesTab } from './domain';

// Autofill keeps the exact tldts host gate and does NOT use the core's WHATWG/IDNA
// `isSameCredentialHost`: on stored domains the core matches more hosts (CVT-690 decision).
// Comparison of browser-canonical tab URLs with 41 stored-domain forms: 1230 pairs, 38 differ.
const broader: readonly (readonly [tab: string, entry: string])[] = [
  ['https://xn--d1acufc.xn--p1ai/login', 'домен.рф'],
  ['https://xn--d1acufc.xn--p1ai/login', 'ДОМЕН.РФ'],
  ['https://xn--w-uga1v8h.pl/login', 'żółw.pl'],
  ['https://xn--fa-hia.de/login', 'faß.de'],
  ['https://example.com/login', 'ｅxample.com'],
  ['https://0example.com/login', '０example.com'],
  ['https://example.com/login', 'example。com'],
  ['https://example.com/login', 'ex%61mple.com'],
  ['https://example.com.evil.com/login', 'example.com%2eevil.com'],
  ['https://example.com/login', 'example.com\\evil.com'],
];
const narrower: readonly (readonly [tab: string, entry: string])[] = [
  ['https://example.com/login', 'example.com.'],
  ['https://example.com./login', 'example.com'],
];

describe('autofill host gate versus the crypto core', () => {
  it.each(broader)('does not fill %s for stored domain %s, which the core would accept', (tab, entry) => {
    expect(isSameCredentialHost(tab, entry)).toBe(true);
    expect(matchesTab(tab, entry)).toBe(false);
  });
  it.each(narrower)('fills %s for stored domain %s, which the core would reject', (tab, entry) => {
    expect(isSameCredentialHost(tab, entry)).toBe(false);
    expect(matchesTab(tab, entry)).toBe(true);
  });
});
