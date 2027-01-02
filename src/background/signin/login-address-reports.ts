import { isOneClickMuted, ONE_CLICK_DISABLED_KEY, ONE_CLICK_MUTED_KEY } from '@shared/config/one-click-preferences';
import { registrableDomain } from '@shared/security/domain';
import type { CapturePreferenceStore } from '../capture/preferences';
import type { EntryUsageSession } from '../vault/entry-usage';
import { SealedProfiles, type ProfileStorage } from '../vault/sealed-profiles';

export const LOGIN_ADDRESS_REPORTS_KEY = 'palladin.login-address-reports.v1';
const DOCUMENT = 'login-address-reports/v1';
const HOUR_MS = 60 * 60_000;
const REPEAT_AFTER_MS = 7 * 24 * HOUR_MS;
const MAX_WAITING = 50;
const MAX_REPORTED = 500;

export interface LoginAddressReport {
  readonly siteHost: string;
  readonly loginUrl: string;
  readonly outcome: 'worked' | 'failed';
}
interface WaitingReport extends LoginAddressReport { readonly dueAt: number }
interface SentReport extends LoginAddressReport { readonly sentAt: number }
interface State { readonly waiting: readonly WaitingReport[]; readonly reported: readonly SentReport[] }
type Session = Pick<EntryUsageSession, 'profileId' | 'seal' | 'open'>;

/** `later`: offline, over the daily limit or a server error. */
export type ReportAnswer = 'accepted' | 'rejected' | 'later';

const EMPTY: State = { waiting: [], reported: [] };

/**
 * Votes for the shared catalog. Each waits 1-24 hours, so the server does not learn when the user
 * signed in. The server keeps the latest vote per account and site, so only the newest one waits, and
 * the same outcome for an address leaves this browser at most once in 7 days. Stored only sealed.
 */
export class LoginAddressReports {
  private session: Session | null = null;
  private state = EMPTY;
  private operations: Promise<void> = Promise.resolve();
  private readonly profiles: SealedProfiles;

  constructor(private readonly storage: ProfileStorage, private readonly now: () => number, private readonly random: () => number,
    private readonly capture: Pick<CapturePreferenceStore, 'getProfile'>) {
    this.profiles = new SealedProfiles(LOGIN_ADDRESS_REPORTS_KEY, storage);
  }

  open(session: Session): void {
    this.close();
    this.session = session;
    void this.enqueue(async () => {
      const payload = await this.profiles.read(session.profileId);
      if (payload === null || this.session !== session) return;
      const state = decode(session.open(payload)), waiting = state.waiting.filter(isUsableByOthers);
      this.state = { ...state, waiting };
      if (waiting.length < state.waiting.length) await this.save(session, this.state);
    });
  }

  close(): void { this.session = null; this.state = EMPTY; }

  forget(profileId: string): Promise<void> { return this.profiles.remove(profileId); }

  schedule(report: LoginAddressReport): Promise<void> {
    if (!isUsableByOthers(report)) return Promise.resolve();
    return this.change((state) => {
      if (state.waiting.some((item) => sameVote(item, report))) return state;
      const waiting = state.waiting.filter((item) => item.siteHost !== report.siteHost);
      const repeatAt = (state.reported.filter((item) => sameVote(item, report)).at(-1)?.sentAt ?? -Infinity) + REPEAT_AFTER_MS;
      const current = lastSent(state, report.siteHost);
      if (current && sameVote(current, report) && this.now() < repeatAt) return { ...state, waiting };
      return { ...state, waiting: [...waiting, { ...report, dueAt: this.dueAt(Math.max(this.now(), repeatAt)) }].slice(-MAX_WAITING) };
    });
  }

  /**
   * Sends at most one report, so that several sites never leave together. `needed` says whether the
   * catalog needs the vote; a correction of an earlier vote is sent without it. Votes for a site muted
   * since, for the toast or for saving, or all of them if the toast was turned off, are discarded.
   * Unread preferences send nothing.
   */
  sendDue(needed: (report: LoginAddressReport) => boolean, send: (report: LoginAddressReport) => Promise<ReportAnswer>): Promise<void> {
    return this.enqueue(async () => {
      const { session } = this;
      if (session === null) return;
      const [oneClick, { mutedSites }] = await Promise.all([
        this.storage.get([ONE_CLICK_DISABLED_KEY, ONE_CLICK_MUTED_KEY]), this.capture.getProfile(session.profileId),
      ]);
      if (this.session !== session) return;
      const allowed = this.state.waiting.filter(({ siteHost }) => !isOneClickMuted(oneClick, siteHost)
        && !mutedSites.includes(registrableDomain(siteHost) ?? siteHost));
      if (allowed.length < this.state.waiting.length) await this.save(session, { ...this.state, waiting: allowed });
      const unneeded = this.state.waiting.filter((item) => item.dueAt <= this.now() && !needed(item) && !corrects(this.state, item));
      if (unneeded.length > 0) await this.save(session, { ...this.state, waiting: this.state.waiting.filter((item) => !unneeded.includes(item)) });
      const due = this.state.waiting.find((item) => item.dueAt <= this.now());
      if (due === undefined || this.session !== session) return;
      const { siteHost, loginUrl, outcome } = due;
      const others = this.state.waiting.filter((item) => item !== due);
      // Postponed before sending: a worker stopped now must not retry at once.
      await this.save(session, { ...this.state, waiting: [...others, { ...due, dueAt: this.dueAt() }] });
      if (this.session !== session || await send({ siteHost, loginUrl, outcome }).catch(() => 'later' as const) === 'later') return;
      await this.save(session, { waiting: others, reported: [...this.state.reported, { siteHost, loginUrl, outcome, sentAt: this.now() }].slice(-MAX_REPORTED) });
    });
  }

  private dueAt(from = this.now()): number { return from + HOUR_MS + Math.floor(this.random() * 23 * HOUR_MS); }

  private change(update: (state: State) => State): Promise<void> {
    const { session } = this;
    return this.enqueue(async () => {
      if (session === null || this.session !== session) return;
      const next = update(this.state);
      if (next !== this.state) await this.save(session, next);
    });
  }

  private async save(session: Session, state: State): Promise<void> {
    if (this.session !== session) return;
    this.state = state;
    await this.profiles.write(session.profileId,
      session.seal(new TextEncoder().encode(JSON.stringify({ document: DOCUMENT, ...state }))));
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    this.operations = this.operations.then(operation).catch(() => undefined);
    return this.operations;
  }
}

/** Other users open a catalog address only on the exact Entry host, so a vote for another host would only disclose browsing. */
function isUsableByOthers({ siteHost, loginUrl }: LoginAddressReport): boolean { return new URL(loginUrl).hostname === siteHost; }

function sameVote(a: LoginAddressReport, b: LoginAddressReport): boolean {
  return a.siteHost === b.siteHost && a.loginUrl === b.loginUrl && a.outcome === b.outcome;
}
function lastSent({ reported }: State, siteHost: string): SentReport | undefined {
  return reported.filter((item) => item.siteHost === siteHost).at(-1);
}
function corrects(state: State, report: LoginAddressReport): boolean {
  const last = lastSent(state, report.siteHost);
  return last !== undefined && last.loginUrl === report.loginUrl && last.outcome !== report.outcome;
}

function decode(plaintext: Uint8Array): State {
  try {
    const { document, waiting, reported } = JSON.parse(new TextDecoder().decode(plaintext)) as State & { document: string };
    return document === DOCUMENT ? { waiting, reported } : EMPTY;
  } finally { plaintext.fill(0); }
}
