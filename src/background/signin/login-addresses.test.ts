import { describe, expect, it, vi } from 'vitest';
import { EntryUsage } from '../vault/entry-usage';
import { LoginAddresses } from './login-addresses';

const SITE = 'www.example.com', HOME = 'https://www.example.com/', LOGIN = 'https://www.example.com/login';
const ACCOUNT = { siteHost: SITE, username: 'ada@example.org' };

function setup(published: Record<string, string> = {}) {
  let now = 1_000;
  const usage = new EntryUsage(undefined, () => now);
  const reports = { schedule: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) };
  const catalog = { ready: async () => undefined, available: true, get: (host: string) => published[host] ?? null };
  const addresses = new LoginAddresses({ usage, reports, catalog, now: () => now });
  const signIn = (url = LOGIN, account = ACCOUNT) => {
    addresses.formSubmitted(1, url, 'login', null, null);
    addresses.accountRecognized(1, HOME, account);
    addresses.signedIn(1, HOME);
  };
  return { usage, reports, addresses, signIn, published, advance: (ms: number) => { now += ms; } };
}

describe('choosing an address', () => {
  it('prefers the private address and falls back to the catalog when it failed', () => {
    const t = setup({ [SITE]: LOGIN });
    expect(t.addresses.destination(SITE, HOME, [])).toBe(LOGIN);
    t.usage.rememberLoginAddress(SITE, 'https://accounts.example.com/signin');
    expect(t.addresses.destination(SITE, HOME, [])).toBe('https://accounts.example.com/signin');
    t.addresses.failed(SITE, 'https://accounts.example.com/signin');
    expect(t.addresses.destination(SITE, HOME, [])).toBe(LOGIN);
  });
  it('uses a catalog address on another host only when the page links to that host', () => {
    const t = setup({ [SITE]: 'https://evil.example.com/login' });
    expect(t.addresses.destination(SITE, HOME, [])).toBeNull();
    expect(t.addresses.destination(SITE, HOME, ['www.example.com', 'example.com'])).toBeNull();
    expect(t.addresses.destination(SITE, HOME, ['evil.example.com'])).toBe('https://evil.example.com/login');
  });
  it('does not open the page that is already shown, nor a failed catalog address', () => {
    const t = setup({ [SITE]: LOGIN });
    expect(t.addresses.destination(SITE, `${LOGIN}?next=/`, [])).toBeNull();
    t.addresses.failed(SITE, LOGIN);
    expect(t.addresses.destination(SITE, HOME, [])).toBeNull();
    expect(t.addresses.isKnown([SITE])).toBe(false);
  });
  it('names a page link only when it equals a known address', () => {
    const t = setup({ [SITE]: LOGIN });
    expect(t.addresses.knownLink([SITE], [HOME, LOGIN])).toBe(LOGIN);
    expect(t.addresses.knownLink([SITE], [HOME])).toBeNull();
    expect(t.addresses.knownLink(['other.example.com'], [LOGIN])).toBeNull();
  });
});

describe('learning an address', () => {
  it('needs a submitted form, the saved account and a signed-in page, in any order of the last two', () => {
    const t = setup();
    expect(t.addresses.formSubmitted(1, `${LOGIN}?next=/`, 'login', null, null)).toBe(true);
    t.addresses.signedIn(1, HOME);
    expect(t.usage.loginAddress(SITE)).toBeNull();
    t.addresses.accountRecognized(1, HOME, ACCOUNT);
    expect(t.usage.loginAddress(SITE)).toMatchObject({ loginUrl: LOGIN, failed: false });
    expect(t.reports.schedule).toHaveBeenCalledExactlyOnceWith({ siteHost: SITE, loginUrl: LOGIN, outcome: 'worked' });
    const other = setup(); other.signIn();
    expect(other.usage.loginAddress(SITE)).toMatchObject({ loginUrl: LOGIN });
  });
  it('learns nothing without a sign-in, for another tab or site, after 5 minutes or a lock', () => {
    const t = setup();
    t.addresses.formSubmitted(1, LOGIN, 'login', ACCOUNT, null);
    t.addresses.signedIn(2, HOME); t.addresses.signedIn(1, 'https://example.net/');
    expect(t.usage.loginAddress(SITE)).toBeNull();
    t.advance(5 * 60_000); t.addresses.signedIn(1, HOME);
    expect(t.usage.loginAddress(SITE)).toBeNull();
    t.addresses.formSubmitted(1, LOGIN, 'login', ACCOUNT, null); t.addresses.clear(); t.addresses.signedIn(1, HOME);
    expect(t.usage.loginAddress(SITE)).toBeNull();
    expect(t.reports.schedule).not.toHaveBeenCalled();
  });
  it('keeps the first page of a sign-in with several pages', () => {
    const t = setup();
    t.addresses.formSubmitted(1, 'https://accounts.example.com/start', 'identifier', ACCOUNT, null);
    t.addresses.formSubmitted(1, 'https://accounts.example.com/password', 'password', ACCOUNT, null);
    t.addresses.formSubmitted(1, 'https://accounts.example.com/session', 'login', ACCOUNT, null);
    t.addresses.signedIn(1, HOME);
    expect(t.usage.loginAddress(SITE)?.loginUrl).toBe('https://accounts.example.com/start');
  });
  it('does not mix an unfinished sign-in with one to another host or account of the same domain', () => {
    const t = setup(), shop = { siteHost: 'shop.example.com', username: 'ada' };
    t.addresses.formSubmitted(1, LOGIN, 'login', ACCOUNT, null);
    t.addresses.formSubmitted(1, 'https://shop.example.com/enter', 'login', null, null);
    t.addresses.accountRecognized(1, HOME, shop); t.addresses.signedIn(1, HOME);
    expect(t.usage.loginAddress('shop.example.com')?.loginUrl).toBe('https://shop.example.com/enter');
    t.addresses.formSubmitted(1, LOGIN, 'login', ACCOUNT, null);
    t.addresses.formSubmitted(1, 'https://www.example.com/shop-login', 'login', shop, null);
    t.addresses.signedIn(1, HOME);
    expect(t.usage.loginAddress('shop.example.com')?.loginUrl).toBe('https://www.example.com/shop-login');
    expect(t.usage.loginAddress(SITE)).toBeNull();
  });
  it('never learns a password-only page, a route in the fragment, a one-time path or another site', () => {
    const t = setup();
    expect(t.addresses.formSubmitted(1, LOGIN, 'password', ACCOUNT, null)).toBe(false);
    expect(t.addresses.formSubmitted(1, `${HOME}#/login`, 'login', ACCOUNT, null)).toBe(false);
    expect(t.addresses.formSubmitted(1, 'https://www.example.com/login/8f14e45fceea167a', 'login', ACCOUNT, null)).toBe(false);
    t.signIn(LOGIN, { siteHost: 'www.example.net', username: 'ada' });
    expect(t.usage.loginAddress('www.example.net')).toBeNull();
  });
  it('remembers the opened address, not the page it redirected to', () => {
    const t = setup();
    t.addresses.formSubmitted(1, 'https://www.example.com/oauth/4f3c2b1a0d9e8f7a', 'login', ACCOUNT, LOGIN);
    t.addresses.signedIn(1, HOME);
    expect(t.usage.loginAddress(SITE)?.loginUrl).toBe(LOGIN);
  });
  it('does not learn again an address that failed without its query string', () => {
    const t = setup();
    t.addresses.failed(SITE, 'https://www.example.com/index.php');
    t.signIn('https://www.example.com/index.php?route=login');
    expect(t.usage.loginAddress(SITE)?.failed).toBe(true);
    t.signIn('https://www.example.com/index.php');
    expect(t.usage.loginAddress(SITE)?.failed).toBe(false);
  });
});

describe('reporting', () => {
  it('stays silent when the catalog already has the address or the address names the account', () => {
    const known = setup({ [SITE]: LOGIN }); known.signIn();
    expect(known.usage.loginAddress(SITE)?.loginUrl).toBe(LOGIN);
    expect(known.reports.schedule).not.toHaveBeenCalled();
    const personal = setup(); personal.signIn('https://www.example.com/~Ada/login');
    expect(personal.usage.loginAddress(SITE)?.loginUrl).toBe('https://www.example.com/~Ada/login');
    expect(personal.reports.schedule).not.toHaveBeenCalled();
  });
  it('reports a failure only for a published address and always drops the waiting vote', () => {
    const t = setup({ [SITE]: LOGIN });
    t.addresses.failed(SITE, LOGIN);
    expect(t.reports.schedule).toHaveBeenCalledExactlyOnceWith({ siteHost: SITE, loginUrl: LOGIN, outcome: 'failed' });
    t.addresses.failed(SITE, 'https://www.example.com/old');
    expect(t.reports.schedule).toHaveBeenCalledTimes(1);
    expect(t.reports.cancel).toHaveBeenCalledTimes(2);
  });
  it('drops a vote the catalog no longer needs', () => {
    const t = setup(), worked = { siteHost: SITE, loginUrl: LOGIN, outcome: 'worked' as const };
    expect(t.addresses.reportNeeded(worked)).toBe(true);
    expect(t.addresses.reportNeeded({ ...worked, outcome: 'failed' })).toBe(false);
    t.published[SITE] = LOGIN;
    expect(t.addresses.reportNeeded(worked)).toBe(false);
    expect(t.addresses.reportNeeded({ ...worked, outcome: 'failed' })).toBe(true);
  });
});
