export const ENTRY_USAGE_KEY = "palladin.entry-usage.v1";
const DOCUMENT_VERSION = 1;
const MAX_PROFILES = 5;
const MAX_ENTRIES = 500;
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

export interface EntryUsageStorage {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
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

type Entries = ReadonlyMap<string, UsedEntry>;

/** A newer client wrote this document; overwriting it would lose data this version cannot read. */
class NewerDocumentError extends Error {}

/**
 * Which saved logins were used last. Readable only in an unlocked worker: the browser profile
 * and the server hold one encrypted document, so neither shows Entries, sites or times.
 */
export class EntryUsage {
  private session: EntryUsageSession | null = null;
  private entries: Entries = new Map();
  private local: Promise<boolean> = Promise.resolve(true);
  private loaded: Promise<void> = Promise.resolve();
  private writes: Promise<void> = Promise.resolve();
  private syncing: Promise<void> | null = null;

  constructor(private readonly storage?: EntryUsageStorage, private readonly now: () => number = Date.now) {}

  open(session: EntryUsageSession): void {
    this.close();
    this.session = session;
    this.local = this.readLocal(session).catch(() => false);
    this.loaded = this.load(session);
  }

  close(): void {
    this.session = null;
    this.entries = new Map();
    this.local = Promise.resolve(true);
    this.loaded = Promise.resolve();
    this.syncing = null;
  }

  ready(): Promise<void> { return this.loaded; }

  /** Higher is more recent; -1 was never used. */
  rank(vaultId: string, entryId: string): number {
    return this.entries.get(keyOf({ vaultId, entryId }))?.usedAt ?? -1;
  }

  remember(vaultId: string, entryId: string): void {
    // Later than every known use, also when another browser's clock runs ahead.
    const usedAt = Math.max(this.now(), ...[...this.entries.values()].map((entry) => entry.usedAt + 1));
    this.entries = merge(this.entries, [{ vaultId, entryId, usedAt }]);
    const { session } = this;
    // Wait for the stored order first, so an early use cannot replace it with a shorter one.
    if (session) void this.local.then(() => this.persist(session)).catch(() => undefined);
  }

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
    return this.write((profiles) => profiles.filter((profile) => profile.profileId !== profileId));
  }

  private async load(session: EntryUsageSession): Promise<void> {
    if (await this.local || this.session !== session) return;
    await Promise.race([
      this.sync().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, FIRST_SYNC_WAIT_MS)),
    ]);
  }

  private async readLocal(session: EntryUsageSession): Promise<boolean> {
    if (!this.storage) return true;
    await this.writes;
    const stored = (await readProfiles(this.storage)).find((profile) => profile.profileId === session.profileId);
    if (!stored || this.session !== session) return false;
    this.entries = merge(this.entries, decode(session.open(stored.payload)));
    return true;
  }

  private async exchange(session: EntryUsageSession): Promise<void> {
    for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS && this.session === session; attempt++) {
      const remote = await session.pull();
      if (this.session !== session) return;
      const known = remoteEntries(session, remote);
      const merged = merge(this.entries, known.values());
      const changedHere = !same(merged, this.entries);
      this.entries = merged;
      if (changedHere) await this.persist(session);
      if (this.session !== session || same(merged, known)) return;
      if (await session.push(remote.revision, session.seal(encode(merged)))) return;
    }
  }

  private async persist(session: EntryUsageSession): Promise<void> {
    if (this.session !== session) return;
    const { profileId } = session;
    const payload = session.seal(encode(this.entries));
    await this.write((profiles) => [...profiles.filter((profile) => profile.profileId !== profileId), { profileId, payload }]);
  }

  private write(update: (profiles: readonly StoredProfile[]) => readonly StoredProfile[]): Promise<void> {
    const { storage } = this;
    if (!storage) return Promise.resolve();
    const operation = this.writes.then(async () => {
      await storage.set({ [ENTRY_USAGE_KEY]: update(await readProfiles(storage)).slice(-MAX_PROFILES) });
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }
}

function keyOf({ vaultId, entryId }: EntryRef): string { return `${vaultId}:${entryId}`; }

/** The latest use of each Entry wins, so browsers converge in any order of merging. */
function merge(current: Entries, added: Iterable<UsedEntry>): Entries {
  const merged = new Map(current);
  for (const entry of added) {
    const key = keyOf(entry);
    if ((merged.get(key)?.usedAt ?? -1) < entry.usedAt) merged.set(key, entry);
  }
  if (merged.size <= MAX_ENTRIES) return merged;
  return new Map([...merged].sort(([leftKey, left], [rightKey, right]) =>
    right.usedAt - left.usedAt || leftKey.localeCompare(rightKey)).slice(0, MAX_ENTRIES));
}

function same(left: Entries, right: Entries): boolean {
  return left.size === right.size && [...left].every(([key, entry]) => right.get(key)?.usedAt === entry.usedAt);
}

function encode(entries: Entries): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ version: DOCUMENT_VERSION, entries: [...entries.values()] }));
}

function remoteEntries(session: EntryUsageSession, remote: Awaited<ReturnType<EntryUsageSession["pull"]>>): Entries {
  // A document under a replaced member key cannot be opened any more; this browser's copy replaces it.
  if (remote.payload === null || remote.memberKeyVersion !== session.memberKeyVersion) return new Map();
  let plaintext: Uint8Array;
  try { plaintext = session.open(remote.payload); } catch { return new Map(); }
  return merge(new Map(), decode(plaintext));
}

function decode(plaintext: Uint8Array): UsedEntry[] {
  try {
    const document = JSON.parse(new TextDecoder().decode(plaintext)) as { version: number; entries: UsedEntry[] };
    if (document.version !== DOCUMENT_VERSION) throw new NewerDocumentError();
    return document.entries.map(({ vaultId, entryId, usedAt }) => ({ vaultId, entryId, usedAt }));
  } finally { plaintext.fill(0); }
}

interface StoredProfile {
  readonly profileId: string;
  readonly payload: string;
}

async function readProfiles(storage: EntryUsageStorage): Promise<StoredProfile[]> {
  const raw = (await storage.get([ENTRY_USAGE_KEY]))[ENTRY_USAGE_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((profile: unknown): StoredProfile[] =>
    typeof profile === "object" && profile !== null && "profileId" in profile && "payload" in profile
      && typeof profile.profileId === "string" && typeof profile.payload === "string"
      ? [{ profileId: profile.profileId, payload: profile.payload }] : []);
}
