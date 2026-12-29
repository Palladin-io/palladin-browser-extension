import type { LoginFormStage, OneClickCommand, OneClickResult, OneClickStage } from '@shared/messaging/one-click';
import { isSecurePage, matchesTab, registrableDomain } from '@shared/security/domain';
import { loginAddressOf, siteHostOf } from '@shared/security/login-address';
import type { SessionStatus } from '../session/types';
import type { ActiveTab } from '../vault/commands';
import { ENTRY_TYPE_CREDENTIAL, type EntryMetadata } from '../vault/entry-metadata';
import type { LoginAccount, LoginAddresses } from './login-addresses';

const LIFETIME_MS = 60_000;
const MAX_STEPS = 8;
/** The passive locked/signed-out notice repeats at most this often; session storage clears it on browser restart. */
export const SESSION_NOTICE_INTERVAL_MS = 8 * 60 * 60_000;

interface Run {
  readonly id: string;
  readonly vaultId: string;
  readonly entryId: string;
  readonly expiresAt: number;
  readonly session: number;
  host: string;
  moved: boolean;
  valueReleased: boolean;
  steps: number;
  /** One navigation to a remembered address per click; `opened` lasts until that page shows a form or fails. */
  navigated: boolean;
  opened: boolean;
  address: string | null;
  readonly used: Set<OneClickStage>;
}

export interface OneClickDeps {
  now(): number;
  newId(): string;
  getStatus(): Promise<SessionStatus>;
  getMetadata(): Promise<EntryMetadata[]>;
  reportMissingPrompt(url: string): void;
  lastSessionNotice(): Promise<number | null>;
  rememberSessionNotice(at: number): Promise<void>;
  readonly addresses: Pick<LoginAddresses, 'ready' | 'isKnown' | 'knownLink' | 'destination' | 'failed' | 'formSubmitted' | 'awaitsSignIn' | 'signedIn' | 'settled' | 'clearTab'>;
  /** The Entry Palladin last filled in this tab on this exact host. */
  filledEntry(tabId: number, url: string): { readonly vaultId: string; readonly entryId: string } | null;
  /** False when this exact document is no longer the one shown in the tab. */
  openAddress(source: ActiveTab, url: string): Promise<boolean>;
}

/**
 * Memory-only authority for one explicit "Sign in" click. It permits stages; it
 * never releases a value. Every value still passes the normal fill gates.
 */
export class OneClickRuns {
  private readonly byTab = new Map<number, Run>();
  private readonly hiddenHosts = new Map<number, string>();
  private session = 0;
  private noticeClaim: Promise<boolean> = Promise.resolve(false);
  constructor(private readonly deps: OneClickDeps) {}

  clearTab(tabId: number): void { this.byTab.delete(tabId); this.hiddenHosts.delete(tabId); this.deps.addresses.clearTab(tabId); }
  clear(): void { this.session++; this.byTab.clear(); }

  async dispatch(command: OneClickCommand, source: ActiveTab): Promise<OneClickResult> {
    if (command.type === 'stop') {
      if (this.byTab.get(source.id)?.id === command.runId) this.byTab.delete(source.id);
      return { status: 'stopped' };
    }
    const host = httpsHost(source.url);
    if (command.type === 'dismiss') {
      this.byTab.delete(source.id);
      if (host !== null) this.hiddenHosts.set(source.id, host);
      return { status: 'hidden' };
    }
    if (command.type === 'session-notice') {
      const claim = this.noticeClaim.then(() => this.claimSessionNotice(), () => this.claimSessionNotice());
      this.noticeClaim = claim;
      return { status: await claim ? 'granted' : 'hidden' };
    }
    if (command.type === 'prompt-missing') {
      if (await this.missingPromptHasEntry(source)) this.deps.reportMissingPrompt(source.url);
      return { status: 'idle' };
    }
    const session = this.session;
    const unlocked = await this.deps.getStatus() === 'unlocked';
    const metadata = unlocked ? await this.deps.getMetadata() : [];
    if (!unlocked || session !== this.session) { this.byTab.delete(source.id); return { status: command.type === 'step' ? 'stopped' : 'idle' }; }
    if (command.type === 'start') {
      this.byTab.delete(source.id);
      this.deps.addresses.clearTab(source.id);
      const entry = this.entry(metadata, command.vaultId, command.entryId, source.url);
      if (host === null || entry === null) return { status: 'idle' };
      const run: Run = { id: this.deps.newId(), vaultId: command.vaultId, entryId: command.entryId, session,
        expiresAt: this.deps.now() + LIFETIME_MS, host, moved: false, valueReleased: false, steps: 0, used: new Set(), navigated: false, opened: false, address: null };
      this.byTab.set(source.id, run);
      return this.view(run, entry, source.url);
    }
    if (command.type === 'signed-in') { this.deps.addresses.signedIn(source.id, source.url); return { status: 'idle' }; }
    if (command.type === 'settled') { this.deps.addresses.settled(source.id, source.url, command.links); return { status: 'idle' }; }
    if (command.type === 'form') return this.formSubmitted(command.stage, metadata, source);
    if (command.type === 'links') {
      await this.deps.addresses.ready();
      const link = this.session === session ? this.deps.addresses.knownLink(this.siteHosts(metadata, source.url), command.links) : null;
      return link === null ? { status: 'idle' } : { status: 'link', link };
    }

    const awaits = command.type === 'resume' && this.deps.addresses.awaitsSignIn(source.id, source.url) ? { awaitsSignIn: true as const } : {};
    if (command.type === 'resume') {
      if (this.hiddenHosts.get(source.id) !== host) this.hiddenHosts.delete(source.id);
      else if (!this.byTab.has(source.id)) return { status: 'hidden', ...awaits };
    }
    const run = this.byTab.get(source.id);
    const entry = run ? this.entry(metadata, run.vaultId, run.entryId, source.url) : null;
    if (!run || host === null || entry === null || run.session !== this.session
      || this.deps.now() >= run.expiresAt || !this.sameHost(run, host)) {
      this.byTab.delete(source.id);
      if (command.type !== 'resume') return { status: 'stopped' };
      await this.deps.addresses.ready();
      const known = this.session === session && this.deps.addresses.isKnown(this.siteHosts(metadata, source.url));
      return { status: 'idle', ...awaits, ...(known ? { addressKnown: true as const } : {}) };
    }
    if (command.type === 'navigate') return this.navigate(run, command, entry, source);
    if (command.type === 'address-missed') return this.addressMissed(run, command, entry, source);
    if (command.type !== 'step') return { ...this.view(run, entry, source.url), ...awaits };

    // A combined form after a rejected password must not submit that password again.
    if (command.runId !== run.id || run.steps >= MAX_STEPS || run.used.has(command.stage)
      || (command.stage === 'login' && run.used.has('password'))) {
      this.byTab.delete(source.id);
      return { status: 'stopped' };
    }
    run.steps++;
    run.opened = false;
    if (command.stage === 'entry') run.address = null;
    run.used.add(command.stage);
    if (command.stage === 'login') { run.used.add('identifier'); run.used.add('password'); }
    if (command.stage !== 'entry') { run.valueReleased = true; run.used.add('entry'); }
    return { status: 'granted' };
  }

  /** Opens the remembered address once, before anything else was done in this run. */
  private async navigate(run: Run, command: Extract<OneClickCommand, { type: 'navigate' }>, entry: EntryMetadata, source: ActiveTab): Promise<OneClickResult> {
    if (command.runId !== run.id) { this.byTab.delete(source.id); return { status: 'stopped' }; }
    if (run.navigated || run.used.size > 0) return { status: 'idle' };
    await this.deps.addresses.ready();
    const siteHost = siteHostOf(entry.urlDomain);
    const address = siteHost === null ? null : this.deps.addresses.destination(siteHost, source.url);
    // A second request may have passed the check above while this one waited.
    if (address === null || run.navigated || this.byTab.get(source.id) !== run
      || (run.moved && httpsHost(address) !== run.host)) return { status: 'idle' };
    Object.assign(run, { navigated: true, opened: true, address });
    if (await this.deps.openAddress(source, address).catch(() => false)) return { status: 'granted' };
    Object.assign(run, { opened: false, address: null });
    return { status: 'idle' };
  }

  private addressMissed(run: Run, command: Extract<OneClickCommand, { type: 'address-missed' }>, entry: EntryMetadata, source: ActiveTab): OneClickResult {
    const { address } = run, siteHost = siteHostOf(entry.urlDomain);
    if (command.runId !== run.id || !run.opened || address === null || siteHost === null) return { status: 'idle' };
    Object.assign(run, { opened: false, address: null });
    // A redirect to a page that says nothing about the session may mean the user is signed in.
    if (command.reason !== 'no-form' || loginAddressOf(source.url) === address) this.deps.addresses.failed(siteHost, address);
    return { status: 'granted' };
  }

  private formSubmitted(stage: LoginFormStage, metadata: readonly EntryMetadata[], source: ActiveTab): OneClickResult {
    const run = this.byTab.get(source.id);
    const used = run ?? this.deps.filledEntry(source.id, source.url);
    const entry = used ? this.entry(metadata, used.vaultId, used.entryId, source.url) : null;
    const siteHost = siteHostOf(entry?.urlDomain);
    const account: LoginAccount | null = entry && siteHost !== null ? { siteHost, username: entry.username! } : null;
    return { status: this.deps.addresses.formSubmitted(source.id, source.url, stage, account, run?.address ?? null) ? 'granted' : 'idle' };
  }

  private siteHosts(metadata: readonly EntryMetadata[], url: string): string[] {
    const hosts = metadata.filter(item => this.entry([item], item.vaultId, item.id, url) !== null).map(item => siteHostOf(item.urlDomain));
    return [...new Set(hosts)].filter(host => host !== null);
  }

  /** Serialized across tabs so one browser session sees a single notice per interval. */
  private async claimSessionNotice(): Promise<boolean> {
    if (await this.deps.getStatus() === 'unlocked') return false;
    const now = this.deps.now();
    const last = await this.deps.lastSessionNotice();
    if (last !== null && last <= now && now - last < SESSION_NOTICE_INTERVAL_MS) return false;
    await this.deps.rememberSessionNotice(now);
    return true;
  }

  /** The worker, not the page, decides that a saved entry exists for this host. */
  private async missingPromptHasEntry(source: ActiveTab): Promise<boolean> {
    const host = httpsHost(source.url);
    if (host === null || this.hiddenHosts.get(source.id) === host || await this.deps.getStatus() !== 'unlocked') return false;
    return (await this.deps.getMetadata()).some(entry => this.entry([entry], entry.vaultId, entry.id, source.url) !== null);
  }

  /** One move within the registrable domain, only while nothing has been released. */
  private sameHost(run: Run, host: string): boolean {
    if (run.host === host) return true;
    const site = registrableDomain(host);
    if (run.moved || run.valueReleased || site === null || site !== registrableDomain(run.host)) return false;
    run.host = host;
    run.moved = true;
    return true;
  }

  private entry(metadata: readonly EntryMetadata[], vaultId: string, entryId: string, url: string): EntryMetadata | null {
    const entry = metadata.find(item => item.vaultId === vaultId && item.id === entryId);
    return entry && entry.type === ENTRY_TYPE_CREDENTIAL && entry.urlDomain && entry.username !== undefined
      && isSecurePage(url) && matchesTab(url, entry.urlDomain, { exactSubdomain: false }) ? entry : null;
  }

  private view(run: Run, entry: EntryMetadata, url: string): OneClickResult {
    return { status: 'run', run: { runId: run.id, vaultId: run.vaultId, entryId: run.entryId, name: entry.name,
      username: entry.username!, match: matchesTab(url, entry.urlDomain!) ? 'exact' : 'related', opened: run.opened } };
  }
}

function httpsHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.hostname.toLowerCase().replace(/\.$/, '') : null;
  } catch { return null; }
}
