export const ENTRY_USAGE_KEY = "palladin.entry-usage.v1";
const MAX_PROFILES = 20;
const MAX_ENTRIES_PER_PROFILE = 1_000;

export interface EntryRef {
  readonly vaultId: string;
  readonly entryId: string;
}

interface UsageProfile {
  readonly profileId: string;
  /** Least recent first. */
  readonly entries: readonly EntryRef[];
}

export interface EntryUsageStorage {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}

/**
 * Order in which saved logins were last used. Only opaque IDs are persisted: a host,
 * account name or time would create a readable sign-in history outside the encrypted Vault.
 */
export class EntryUsage {
  private profileId: string | null = null;
  private entries: readonly EntryRef[] = [];
  private loaded: Promise<void> = Promise.resolve();
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly storage?: EntryUsageStorage) {}

  open(profileId: string): void {
    this.close();
    this.profileId = profileId;
    const { storage } = this;
    if (!storage) return;
    this.loaded = this.tail.then(async () => {
      const stored = (await readProfiles(storage)).find((profile) => profile.profileId === profileId)?.entries ?? [];
      if (this.profileId === profileId) this.entries = this.entries.reduce(moveToEnd, stored);
    }).catch(() => undefined);
  }

  close(): void {
    this.profileId = null;
    this.entries = [];
    this.loaded = Promise.resolve();
  }

  ready(): Promise<void> { return this.loaded; }

  /** Higher is more recent; -1 was never used. */
  rank(vaultId: string, entryId: string): number {
    return this.entries.findIndex((entry) => entry.vaultId === vaultId && entry.entryId === entryId);
  }

  remember(vaultId: string, entryId: string): void {
    const used = { vaultId, entryId };
    this.entries = moveToEnd(this.entries, used);
    const { profileId } = this;
    if (profileId === null) return;
    void this.change((profiles) => {
      const previous = profiles.find((profile) => profile.profileId === profileId)?.entries ?? [];
      return [...profiles.filter((profile) => profile.profileId !== profileId),
        { profileId, entries: moveToEnd(previous, used) }];
    }).catch(() => undefined);
  }

  forget(profileId: string): Promise<void> {
    return this.change((profiles) => profiles.filter((profile) => profile.profileId !== profileId));
  }

  private change(update: (profiles: readonly UsageProfile[]) => readonly UsageProfile[]): Promise<void> {
    const { storage } = this;
    if (!storage) return Promise.resolve();
    const operation = this.tail.then(async () => {
      await storage.set({ [ENTRY_USAGE_KEY]: update(await readProfiles(storage)).slice(-MAX_PROFILES) });
    });
    this.tail = operation.catch(() => undefined);
    return operation;
  }
}

function moveToEnd(entries: readonly EntryRef[], used: EntryRef): readonly EntryRef[] {
  return [...entries.filter((entry) => entry.vaultId !== used.vaultId || entry.entryId !== used.entryId), used]
    .slice(-MAX_ENTRIES_PER_PROFILE);
}

async function readProfiles(storage: EntryUsageStorage): Promise<UsageProfile[]> {
  const raw = (await storage.get([ENTRY_USAGE_KEY]))[ENTRY_USAGE_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((profile: unknown): UsageProfile[] => {
    if (!record(profile) || !bounded(profile.profileId) || !Array.isArray(profile.entries)) return [];
    return [{ profileId: profile.profileId, entries: profile.entries.flatMap((entry: unknown): EntryRef[] =>
      record(entry) && bounded(entry.vaultId) && bounded(entry.entryId)
        ? [{ vaultId: entry.vaultId, entryId: entry.entryId }] : []).slice(-MAX_ENTRIES_PER_PROFILE) }];
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function bounded(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512;
}
