import type { EntryUsageSession } from '../vault/entry-usage';
import { SealedProfiles, type ProfileStorage } from '../vault/sealed-profiles';

export const LOGIN_ADDRESS_REPORTS_KEY = 'palladin.login-address-reports.v1';
const DOCUMENT = 'login-address-reports/v1';
const HOUR_MS = 60 * 60_000;
const MAX_WAITING = 50;
const MAX_REPORTED = 500;

export interface LoginAddressReport {
  readonly siteHost: string;
  readonly loginUrl: string;
  readonly outcome: 'worked' | 'failed';
}
interface WaitingReport extends LoginAddressReport { readonly dueAt: number }
interface State { readonly waiting: readonly WaitingReport[]; readonly reported: readonly string[] }
type Session = Pick<EntryUsageSession, 'profileId' | 'seal' | 'open'>;

/** `later`: offline, over the daily limit or a server error. */
export type ReportAnswer = 'accepted' | 'rejected' | 'later';

const EMPTY: State = { waiting: [], reported: [] };

/**
 * Votes for the shared catalog. Each waits 1-24 hours, so the server does not learn when the user
 * signed in, and each address is reported at most once from this browser. Stored only sealed.
 */
export class LoginAddressReports {
  private session: Session | null = null;
  private state = EMPTY;
  private operations: Promise<void> = Promise.resolve();
  private readonly profiles: SealedProfiles;

  constructor(storage: ProfileStorage, private readonly now: () => number, private readonly random: () => number) {
    this.profiles = new SealedProfiles(LOGIN_ADDRESS_REPORTS_KEY, storage);
  }

  open(session: Session): void {
    this.close();
    this.session = session;
    void this.enqueue(async () => {
      const payload = await this.profiles.read(session.profileId);
      if (payload !== null && this.session === session) this.state = decode(session.open(payload));
    });
  }

  close(): void { this.session = null; this.state = EMPTY; }

  forget(profileId: string): Promise<void> { return this.profiles.remove(profileId); }

  schedule(report: LoginAddressReport): Promise<void> {
    return this.change((state) => {
      const key = keyOf(report);
      if (state.reported.includes(key) || state.waiting.some((item) => keyOf(item) === key)) return state;
      return { ...state, waiting: [...state.waiting, { ...report, dueAt: this.dueAt() }].slice(-MAX_WAITING) };
    });
  }

  /** The address failed before its report left this browser. */
  cancel(address: Omit<LoginAddressReport, 'outcome'>): Promise<void> {
    return this.change((state) => ({ ...state, waiting: state.waiting.filter((item) => keyOf(item) !== keyOf(address)) }));
  }

  /** Sends at most one report, so that several sites never leave together. */
  sendDue(needed: (report: LoginAddressReport) => boolean, send: (report: LoginAddressReport) => Promise<ReportAnswer>): Promise<void> {
    return this.enqueue(async () => {
      const { session } = this;
      if (session === null) return;
      const unneeded = this.state.waiting.filter((item) => item.dueAt <= this.now() && !needed(item));
      if (unneeded.length > 0) await this.save(session, { ...this.state, waiting: this.state.waiting.filter((item) => !unneeded.includes(item)) });
      const due = this.state.waiting.find((item) => item.dueAt <= this.now());
      if (due === undefined || this.session !== session) return;
      const { siteHost, loginUrl, outcome } = due;
      const others = this.state.waiting.filter((item) => item !== due);
      // Postponed before sending: a worker stopped now must not retry at once.
      await this.save(session, { ...this.state, waiting: [...others, { ...due, dueAt: this.dueAt() }] });
      if (this.session !== session || await send({ siteHost, loginUrl, outcome }).catch(() => 'later' as const) === 'later') return;
      await this.save(session, { waiting: others, reported: [...this.state.reported, keyOf(due)].slice(-MAX_REPORTED) });
    });
  }

  private dueAt(): number { return this.now() + HOUR_MS + Math.floor(this.random() * 23 * HOUR_MS); }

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

function keyOf({ siteHost, loginUrl }: Omit<LoginAddressReport, 'outcome'>): string { return `${siteHost} ${loginUrl}`; }

function decode(plaintext: Uint8Array): State {
  try {
    const { document, waiting, reported } = JSON.parse(new TextDecoder().decode(plaintext)) as State & { document: string };
    return document === DOCUMENT ? { waiting, reported } : EMPTY;
  } finally { plaintext.fill(0); }
}
