const MAX_PROFILES = 5;

export interface ProfileStorage {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}

interface StoredProfile {
  readonly profileId: string;
  readonly payload: string;
}

/** One sealed document per account under one storage key. Holds ciphertext only; the caller seals. */
export class SealedProfiles {
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly key: string, private readonly storage: ProfileStorage) {}

  async read(profileId: string): Promise<string | null> {
    await this.writes;
    return (await this.all()).find((profile) => profile.profileId === profileId)?.payload ?? null;
  }

  write(profileId: string, payload: string): Promise<void> {
    return this.update((profiles) => [...profiles.filter((profile) => profile.profileId !== profileId), { profileId, payload }]);
  }

  remove(profileId: string): Promise<void> {
    return this.update((profiles) => profiles.filter((profile) => profile.profileId !== profileId));
  }

  private update(change: (profiles: readonly StoredProfile[]) => readonly StoredProfile[]): Promise<void> {
    const operation = this.writes.then(async () => {
      await this.storage.set({ [this.key]: change(await this.all()).slice(-MAX_PROFILES) });
    });
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  private async all(): Promise<StoredProfile[]> {
    const raw = (await this.storage.get([this.key]))[this.key];
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((profile: unknown): StoredProfile[] =>
      typeof profile === "object" && profile !== null && "profileId" in profile && "payload" in profile
        && typeof profile.profileId === "string" && typeof profile.payload === "string"
        ? [{ profileId: profile.profileId, payload: profile.payload }] : []);
  }
}
