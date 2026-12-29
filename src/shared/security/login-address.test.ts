import { describe, expect, it } from 'vitest';
import { isLoginAddressFor, loginAddressOf, siteHostOf } from './login-address';

describe('login address', () => {
  it('keeps only the host and path', () => {
    expect(loginAddressOf('https://Accounts.Example.com/Sign-in?next=/a&token=secret#x')).toBe('https://accounts.example.com/Sign-in');
    expect(loginAddressOf('https://example.com')).toBe('https://example.com/');
    expect(loginAddressOf('https://example.com:443/login')).toBe('https://example.com/login');
  });
  it.each([
    'http://example.com/login', 'https://user@example.com/login', 'https://user:pass@example.com/login', 'https://example.com:8443/login',
    'https://127.0.0.1/login', 'https://[::1]/login', 'https://localhost/login', 'https://intranet/login', 'https://printer.local/login',
    'https://api.internal/login', 'https://app.localhost/login', 'https://example.com./login', 'https://co.uk/login',
    'https://example.com/log%69n', 'https://example.com/zażółć', 'https://example.com/a;b', `https://example.com/${'a/'.repeat(101)}`,
    'https://example.com/login/abcdefghijklmnopqrst', 'https://example.com/3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'https://example.com/r/ab12cd34',
    'https://example.com/logout', 'https://example.com/account/sign-out', 'https://example.com/signup', 'javascript:alert(1)', 'not a url', '',
  ])('rejects %s', raw => expect(loginAddressOf(raw)).toBeNull());
  it('accepts ordinary words, versions and short numbers', () => {
    for (const path of ['/users/sign_in', '/v3/signin/identifier', '/login.php', '/auth/login24', '/~team/login'])
      expect(loginAddressOf(`https://example.com${path}`)).toBe(`https://example.com${path}`);
  });
});

describe('address of an Entry host', () => {
  it('requires the canonical form and the same registrable domain', () => {
    expect(isLoginAddressFor('www.example.com', 'https://accounts.example.com/login')).toBe(true);
    expect(isLoginAddressFor('www.example.com', 'https://example.net/login')).toBe(false);
    expect(isLoginAddressFor('one.github.io', 'https://two.github.io/login')).toBe(false);
    expect(isLoginAddressFor('www.example.com', 'https://www.example.com/login?next=1')).toBe(false);
    expect(isLoginAddressFor('WWW.example.com', 'https://www.example.com/login')).toBe(false);
  });
  it('normalizes a stored domain', () => {
    expect(siteHostOf('Accounts.Example.com')).toBe('accounts.example.com');
    expect(siteHostOf('10.0.0.1')).toBeNull();
    expect(siteHostOf('nas.local')).toBeNull();
    expect(siteHostOf(undefined)).toBeNull();
  });
});
