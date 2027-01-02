import { isLoginAddressFor } from "@shared/security/login-address";
import { SealedProfiles, type ProfileStorage } from "./sealed-profiles";

export const ENTRY_USAGE_KEY = "palladin.entry-usage.v1";
const DOCUMENT_VERSION = 1;
const MAX_ENTRIES = 500;
/** With 500 Entries still below the 128 KiB limit of the sealed document. */
const MAX_LOGIN_ADDRESSES = 150;
const MAX_LOGIN_ADDRESS_LENGTH = 300;
const MAX_SYNC_ATTEMPTS = 3;
/** Only a browser without its own copy waits for the server, so suggestions are never held up for long. */
const FIRST_SYNC_WAIT_MS = 2_000;

export interface EntryRef {
  readonly vaultId: string;
  readonly entryId: string;
}

interface UsedEntry extends EntryRef {
  readonly usedAt: number;
}

export interface LoginAddress {
  readonly siteHost: string;
  readonly loginUrl: string;
  /** The address stopped leading to a login form. Kept so that another browser cannot bring it back. */
  readonly failed: boolean;
}

interface StoredLoginAddress extends LoginAddress {
  readonly usedAt: number;
}

/** One unlocked account. Every method throws once that session has ended. */
export interface EntryUsageSession {
  readonly profileId: string;
  readonly memberKeyVersion: number;
  seal(plaintext: Uint8Array): string;
  open(payload: string): Uint8Array;
  pull(): Promise<{ readonly revision: number; readonly memberKeyVersion: number | null; readonly payload: string | null }>;
  /** False when another browser wrote first. */
  push(expectedRevision: number, payload: string): Promise<boolean>;
}

type Dated<T extends { readonly usedAt: number }> = ReadonlyMap<string, T>;

/** Fields a newer client added, here or inside an item, are carried along and never dropped. */
interface UsageDocument {
  readonly entries: Dated<UsedEntry>;
  readonly loginAddresses: Dated<StoredLoginAddress>;
  readonly unknown: Readonly<Record<string, unknown>>;
}

const EMPTY: UsageDocument = { entries: new Map(), loginAddresses: new Map(), unknown: {} };

/** A newer client wrote this document; overwriting it would lose data this version cannot read. */
class NewerDocumentError extends Error {}

/**
 * Which saved logins were used last and where their sites sign in. Readable only in an unlocked
 * worker: the browser profile and the server hold one encrypted document, so neither shows Entries,
 * sites or times.
 */
export class EntryUsage {
  private session: EntryUsageSession | null = null;
  private document = EMPTY;
  private local: Promise<boolean> = Promise.resolve(true);
  private loaded: Promise<void> = Promise.resolve();
  private syncing: Promise<void> | null = null;
  private readonly profiles: SealedProfiles | null;

  constructor(storage?: ProfileStorage, private readonly now: () => number = Date.now) {
    this.profiles = storage ? new SealedProfiles(ENTRY_USAGE_KEY, storage) : null;
  }

  open(session: EntryUsageSession): void {
    this.close();
    this.session = session;
    this.local = this.readLocal(session).catch(() => false);
    this.loaded = this.load(session);
  }

  close(): void {
    this.session = null;
    this.document = EMPTY;
    this.local = Promise.resolve(true);
    this.loaded = Promise.resolve();
    this.syncing = null;
  }

  ready(): Promise<void> { return this.loaded; }

  /** Higher is more recent; -1 was never used. */
  rank(vaultId: string, entryId: string): number {
    return this.document.entries.get(keyOf({ vaultId, entryId }))?.usedAt ?? -1;
  }

  remember(vaultId: string, entryId: string): void {
    const { entries } = this.document;
    const used = { ...entries.get(keyOf({ vaultId, entryId })), vaultId, entryId, usedAt: this.nextTime(entries) };
    this.update({ ...this.document, entries: mergeEntries(entries, [used]) });
  }

  loginAddress(siteHost: string): LoginAddress | null {
    const known = this.document.loginAddresses.get(siteHost);
    return known && isLoginAddressFor(siteHost, known.loginUrl) ? known : null;
  }

  rememberLoginAddress(siteHost: string, loginUrl: string): void { this.setLoginAddress(siteHost, loginUrl, false); }
  failLoginAddress(siteHost: string, loginUrl: string): void { this.setLoginAddress(siteHost, loginUrl, true); }

  /** Merges with the server's document. Called in batches: the server sees when it is written. */
  sync(): Promise<void> {
    const { session } = this;
    if (!session) return Promise.resolve();
    if (this.syncing) return this.syncing;
    const running = this.local.then(() => this.exchange(session)).finally(() => {
      if (this.syncing === running) this.syncing = null;
    });
    this.syncing = running;
    return running;
  }

  forget(profileId: string): Promise<void> {
    return this.profiles?.remove(profileId) ?? Promise.resolve();
  }

  private setLoginAddress(siteHost: string, loginUrl: string, failed: boolean): void {
    if (siteHost.length + loginUrl.length > MAX_LOGIN_ADDRESS_LENGTH) return;
    const { loginAddresses } = this.document;
    const address = { ...loginAddresses.get(siteHost), siteHost, loginUrl, failed, usedAt: this.nextTime(loginAddresses) };
    this.update({ ...this.document, loginAddresses: mergeLoginAddresses(loginAddresses, [address]) });
  }

  /** Later than every known use, also when another browser's clock runs ahead. */
  private nextTime(items: Dated<{ readonly usedAt: number }>): number {
    return Math.max(this.now(), ...[...items.values()].map((item) => item.usedAt + 1));
  }

  private update(document: UsageDocument): void {
    this.document = document;
    const { session } = this;
    // Wait for the stored document first, so an early use cannot replace it with a shorter one.
    if (session) void this.local.then(() => this.persist(session)).catch(() => undefined);
  }

  private async load(session: EntryUsageSession): Promise<void> {
    if (await this.local || this.session !== session) return;
    await Promise.race([
      this.sync().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, FIRST_SYNC_WAIT_MS)),
    ]);
  }

  private async readLocal(session: EntryUsageSession): Promise<boolean> {
    if (!this.profiles) return true;
    const payload = await this.profiles.read(session.profileId);
    if (payload === null || this.session !== session) return false;
    this.document = merge(this.document, decode(session.open(payload)));
    return true;
  }

  private async exchange(session: EntryUsageSession): Promise<void> {
    for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS && this.session === session; attempt++) {
      const remote = await session.pull();
      if (this.session !== session) return;
      const known = remoteDocument(session, remote);
      const merged = merge(this.document, known);
      const changedHere = !same(merged, this.document);
      this.document = merged;
      if (changedHere) await this.persist(session);
      if (this.session !== session || same(merged, known)) return;
      if (await session.push(remote.revision, session.seal(encode(merged)))) return;
    }
  }

  private async persist(session: EntryUsageSession): Promise<void> {
    if (this.session !== session) return;
    await this.profiles?.write(session.profileId, session.seal(encode(this.document)));
  }
}

function keyOf({ vaultId, entryId }: EntryRef): string { return `${vaultId}:${entryId}`; }

const mergeEntries = (current: Dated<UsedEntry>, added: Iterable<UsedEntry>) => mergeLatest(current, added, keyOf, MAX_ENTRIES);
const mergeLoginAddresses = (current: Dated<StoredLoginAddress>, added: Iterable<StoredLoginAddress>) =>
  mergeLatest(current, added, (address) => address.siteHost, MAX_LOGIN_ADDRESSES);

/** `added` is the server's or the stored copy: it wins for fields this version does not understand. */
function merge(current: UsageDocument, added: UsageDocument): UsageDocument {
  return {
    entries: mergeEntries(current.entries, added.entries.values()),
    loginAddresses: mergeLoginAddresses(current.loginAddresses, added.loginAddresses.values()),
    unknown: { ...current.unknown, ...added.unknown },
  };
}

/** The latest use of each item wins, so browsers converge in any order of merging. */
function mergeLatest<T extends { readonly usedAt: number }>(
  current: Dated<T>, added: Iterable<T>, key: (item: T) => string, limit: number,
): Dated<T> {
  const merged = new Map(current);
  for (const item of added) {
    const known = merged.get(key(item));
    if (known === undefined || known.usedAt < item.usedAt) merged.set(key(item), item);
    // The same use, possibly completed by a newer client.
    else if (known.usedAt === item.usedAt) merged.set(key(item), { ...known, ...item });
  }
  if (merged.size <= limit) return merged;
  return new Map([...merged].sort(([leftKey, left], [rightKey, right]) =>
    right.usedAt - left.usedAt || leftKey.localeCompare(rightKey)).slice(0, limit));
}

function same(left: UsageDocument, right: UsageDocument): boolean {
  const canonical = ({ entries, loginAddresses, unknown }: UsageDocument) =>
    JSON.stringify(sorted({ entries: Object.fromEntries(entries), loginAddresses: Object.fromEntries(loginAddresses), unknown }));
  return canonical(left) === canonical(right);
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)).map(([key, item]) => [key, sorted(item)]);
}

function encode({ entries, loginAddresses, unknown }: UsageDocument): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({
    ...unknown, version: DOCUMENT_VERSION, entries: [...entries.values()],
    ...(loginAddresses.size > 0 ? { loginAddresses: [...loginAddresses.values()] } : {}),
  }));
}

function remoteDocument(session: EntryUsageSession, remote: Awaited<ReturnType<EntryUsageSession["pull"]>>): UsageDocument {
  // A document under a replaced member key cannot be opened any more; this browser's copy replaces it.
  if (remote.payload === null || remote.memberKeyVersion !== session.memberKeyVersion) return EMPTY;
  let plaintext: Uint8Array;
  try { plaintext = session.open(remote.payload); } catch { return EMPTY; }
  return decode(plaintext);
}

function decode(plaintext: Uint8Array): UsageDocument {
  try {
    const { version, entries, loginAddresses = [], ...unknown } = JSON.parse(new TextDecoder().decode(plaintext)) as
      { version: number; entries: UsedEntry[]; loginAddresses?: StoredLoginAddress[] };
    if (version !== DOCUMENT_VERSION) throw new NewerDocumentError();
    return { entries: mergeEntries(new Map(), entries), loginAddresses: mergeLoginAddresses(new Map(), loginAddresses), unknown };
  } finally { plaintext.fill(0); }
}
