import { registrableDomain } from '@shared/security/domain';
import { isLoginAddressFor, loginAddressOf } from '@shared/security/login-address';
import type { EntryUsage } from '../vault/entry-usage';
import type { LoginAddressCatalog } from './login-address-catalog';
import type { LoginAddressReport, LoginAddressReports } from './login-address-reports';

/** Long enough for an authenticator code or an e-mail check between the password and the account page. */
const ATTEMPT_LIFETIME_MS = 5 * 60_000;

/** The Credential an address belongs to. */
export interface LoginAccount { readonly siteHost: string; readonly username: string }

interface Attempt {
  readonly site: string;
  readonly host: string;
  readonly loginUrl: string;
  readonly hadQuery: boolean;
  readonly startedAt: number;
  readonly account: LoginAccount | null;
  readonly passwordSent: boolean;
  readonly signedIn: boolean;
}

export interface LoginAddressDeps {
  readonly usage: Pick<EntryUsage, 'ready' | 'loginAddress' | 'rememberLoginAddress' | 'failLoginAddress'>;
  readonly catalog: Pick<LoginAddressCatalog, 'ready' | 'available' | 'get'>;
  readonly reports: Pick<LoginAddressReports, 'schedule'>;
  now(): number;
}

/** Decides which remembered login address may be used and learns new ones. Page content never supplies one. */
export class LoginAddresses {
  private readonly attempts = new Map<number, Attempt>();

  constructor(private readonly deps: LoginAddressDeps) {}

  async ready(): Promise<void> { await Promise.all([this.deps.usage.ready(), this.deps.catalog.ready()]); }

  clear(): void { this.attempts.clear(); }
  clearTab(tabId: number): void { this.attempts.delete(tabId); }

  isKnown(siteHosts: readonly string[]): boolean {
    return siteHosts.some((siteHost) => this.candidates(siteHost).length > 0);
  }

  /** The first link that leads to a known address of these Entry hosts. */
  knownLink(siteHosts: readonly string[], links: readonly string[]): string | null {
    const known = new Set(siteHosts.flatMap((siteHost) => this.candidates(siteHost)));
    return links.find((link) => known.has(link)) ?? null;
  }

  /** Where a run for this Entry may navigate, unless the tab is already there. */
  destination(siteHost: string, pageUrl: string): string | null {
    const address = this.candidates(siteHost)[0];
    return address === undefined || address === loginAddressOf(pageUrl) ? null : address;
  }

  /** The address led to no login form. Never called for network, server or CAPTCHA problems. */
  failed(siteHost: string, loginUrl: string): void {
    this.deps.usage.failLoginAddress(siteHost, loginUrl);
    void this.deps.reports.schedule({ siteHost, loginUrl, outcome: 'failed' });
  }

  /** A login form was submitted. `openedAt` is the address a run used to get there. */
  formSubmitted(tabId: number, url: string, stage: 'identifier' | 'password' | 'login', account: LoginAccount | null, openedAt: string | null): boolean {
    const live = this.attempt(tabId, url), { hash, search, hostname: host } = new URL(url);
    // Later pages of one sign-in, also the answer to a rejected password, are not where it starts.
    if (live !== null && (stage === 'password' || live.host === host) && (account === null || live.account === null || account.siteHost === live.account.siteHost)) {
      this.attempts.set(tabId, { ...live, account: account ?? live.account, passwordSent: live.passwordSent || stage !== 'identifier', signedIn: false });
      return true;
    }
    this.attempts.delete(tabId);
    if (stage === 'password' && openedAt === null) return false;
    const loginUrl = openedAt ?? (hash === '' ? loginAddressOf(url) : null), site = registrableDomain(url);
    if (loginUrl === null || site === null) return false;
    this.attempts.set(tabId, { site, host, loginUrl, hadQuery: openedAt === null && search !== '', startedAt: this.deps.now(), account, passwordSent: stage !== 'identifier', signedIn: false });
    return true;
  }

  /** The submitted login equals this saved Credential. */
  accountRecognized(tabId: number, url: string, account: LoginAccount): void {
    const live = this.attempt(tabId, url);
    if (live !== null) this.settle(tabId, { ...live, account });
  }

  awaitsSignIn(tabId: number, url: string): boolean { return this.attempt(tabId, url)?.signedIn === false; }

  /** The page now shows a sign-out control. */
  signedIn(tabId: number, url: string): void {
    const live = this.attempt(tabId, url);
    if (live !== null) this.settle(tabId, { ...live, signedIn: true });
  }

  /**
   * The page stayed free of any sign-in step. Many sites build the menu with their sign-out control
   * only when it is opened. A page that still links to the login form may follow a rejected password.
   */
  settled(tabId: number, url: string, links: readonly string[]): void {
    const live = this.attempt(tabId, url);
    if (live !== null && live.passwordSent && !links.includes(live.loginUrl)) this.settle(tabId, { ...live, signedIn: true });
  }

  /** A catalog address that appeared meanwhile needs no vote; one that vanished needs no warning. */
  reportNeeded({ siteHost, loginUrl, outcome }: LoginAddressReport): boolean {
    return (this.deps.catalog.get(siteHost) === loginUrl) === (outcome === 'failed');
  }

  private settle(tabId: number, attempt: Attempt): void {
    const { account, loginUrl, signedIn } = attempt;
    if (account === null || !signedIn) { this.attempts.set(tabId, attempt); return; }
    this.attempts.delete(tabId);
    const { siteHost, username } = account, known = this.deps.usage.loginAddress(siteHost);
    if (!isLoginAddressFor(siteHost, loginUrl)) return;
    // It failed before without its query string, so it would fail again.
    if (known?.failed && known.loginUrl === loginUrl && attempt.hadQuery) return;
    this.deps.usage.rememberLoginAddress(siteHost, loginUrl);
    if (!namesAccount(`${siteHost} ${loginUrl}`, username))
      void this.deps.reports.schedule({ siteHost, loginUrl, outcome: 'worked' });
  }

  private attempt(tabId: number, url: string): Attempt | null {
    const attempt = this.attempts.get(tabId);
    return attempt && this.deps.now() - attempt.startedAt < ATTEMPT_LIFETIME_MS
      && registrableDomain(url) === attempt.site ? attempt : null;
  }

  /**
   * The user's own address first. One supplied by other users counts only on the Entry's own host:
   * neither the catalog nor a link posted on the page may pick another host to receive a password.
   */
  private candidates(siteHost: string): string[] {
    const own = this.deps.usage.loginAddress(siteHost), published = this.deps.catalog.get(siteHost);
    return [
      ...(own && !own.failed ? [own.loginUrl] : []),
      ...(published !== null && published !== own?.loginUrl && new URL(published).hostname === siteHost ? [published] : []),
    ];
  }
}

/** Such an address points at one person, so it stays private. */
function namesAccount(address: string, username: string): boolean {
  const name = username.toLowerCase();
  return [name, name.split('@')[0]!].some((part) => part.length >= 3 && address.toLowerCase().includes(part));
}
