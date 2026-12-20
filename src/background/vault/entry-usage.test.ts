import { afterEach, describe, expect, it, vi } from "vitest";

import { ENTRY_USAGE_KEY, EntryUsage, type EntryUsageSession } from "./entry-usage";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function browserStorage() {
  const data: Record<string, unknown> = {};
  return { data, get: async () => structuredClone(data), set: async (values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); } };
}

/** Compare-and-set like the backend. `sealed:` stands in for encryption, which the crypto package tests. */
function server() {
  const stored = { revision: 0, memberKeyVersion: null as number | null, payload: null as string | null };
  const session = (profileId = "api:user", memberKeyVersion = 1) => ({
    profileId, memberKeyVersion,
    seal: (plaintext: Uint8Array) => `sealed:${btoa(text(plaintext))}`,
    open: (payload: string) => {
      if (!payload.startsWith("sealed:")) throw new Error("cannot open");
      return new TextEncoder().encode(atob(payload.slice(7)));
    },
    pull: vi.fn(async () => ({ ...stored })),
    push: vi.fn(async (expectedRevision: number, payload: string) => {
      if (expectedRevision !== stored.revision) return false;
      Object.assign(stored, { revision: expectedRevision + 1, memberKeyVersion, payload });
      return true;
    }),
  } satisfies EntryUsageSession);
  return { stored, session };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("entry usage order", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("stores only a sealed document in the browser and restores the order after a lock", async () => {
    const storage = browserStorage(), { session } = server();
    const usage = new EntryUsage(storage);
    usage.open(session());
    await usage.sync();
    usage.remember("v", "a"); usage.remember("v", "b"); usage.remember("v", "a");
    await settle();
    expect(storage.data[ENTRY_USAGE_KEY]).toEqual([{ profileId: "api:user", payload: expect.stringMatching(/^sealed:/) }]);
    usage.close();
    expect(usage.rank("v", "a")).toBe(-1);

    usage.open(session());
    await usage.ready();
    expect(usage.rank("v", "a")).toBeGreaterThan(usage.rank("v", "b"));
  });

  it("gives a new browser the order from the previous one before its first suggestion", async () => {
    const { session } = server();
    const first = new EntryUsage(browserStorage()), second = new EntryUsage(browserStorage());
    first.open(session());
    first.remember("v", "a"); first.remember("v", "b");
    await first.sync();
    second.open(session());
    await second.ready();
    expect(second.rank("v", "b")).toBeGreaterThan(second.rank("v", "a"));
    expect(second.rank("v", "a")).toBeGreaterThan(-1);
  });

  it("does not hold suggestions up when the server does not answer", async () => {
    vi.useFakeTimers();
    const usage = new EntryUsage(browserStorage());
    usage.open({ ...server().session(), pull: () => new Promise(() => undefined) });
    const ready = usage.ready();
    await vi.advanceTimersByTimeAsync(2_000);
    await ready;
    usage.remember("v", "a");
    expect(usage.rank("v", "a")).toBeGreaterThan(-1);
  });

  it("keeps uses from two browsers that write at the same time", async () => {
    const { session, stored } = server();
    const first = new EntryUsage(browserStorage(), () => 1_000), second = new EntryUsage(browserStorage(), () => 2_000);
    const firstSession = session(), secondSession = session();
    first.open(firstSession); second.open(secondSession);
    await Promise.all([first.ready(), second.ready()]);
    first.remember("v", "a"); second.remember("v", "b");
    await Promise.all([first.sync(), second.sync()]);
    expect(firstSession.push.mock.calls.length + secondSession.push.mock.calls.length).toBe(3);
    expect(stored.revision).toBe(2);
    await Promise.all([first.sync(), second.sync()]);
    for (const usage of [first, second]) {
      expect(usage.rank("v", "a")).toBe(1_000);
      expect(usage.rank("v", "b")).toBe(2_000);
    }
  });

  it("writes to the server only when something changed, and never because of a use itself", async () => {
    const { session } = server();
    const current = session(), usage = new EntryUsage(browserStorage());
    usage.open(current);
    usage.remember("v", "a");
    await usage.sync();
    expect(current.push).toHaveBeenCalledTimes(1);
    await usage.sync();
    expect(current.push).toHaveBeenCalledTimes(1);
    usage.remember("v", "b");
    await settle();
    expect(current.push).toHaveBeenCalledTimes(1);
  });

  it("ranks a new use first even when another browser's clock runs ahead", async () => {
    const { session } = server();
    const ahead = new EntryUsage(browserStorage(), () => 9_000), here = new EntryUsage(browserStorage(), () => 1_000);
    ahead.open(session()); ahead.remember("v", "a"); await ahead.sync();
    here.open(session()); await here.ready();
    here.remember("v", "b");
    expect(here.rank("v", "b")).toBeGreaterThan(here.rank("v", "a"));
  });

  it("replaces a document it cannot open, but never one from a newer version", async () => {
    const { session, stored } = server();
    for (const unreadable of [{ revision: 3, memberKeyVersion: 1, payload: "corrupted" }, { revision: 4, memberKeyVersion: 7, payload: "sealed:old-key" }]) {
      Object.assign(stored, unreadable);
      const usage = new EntryUsage(browserStorage());
      usage.open(session()); usage.remember("v", "a");
      await usage.sync();
      expect(stored).toMatchObject({ revision: unreadable.revision + 1, memberKeyVersion: 1 });
    }
    const newer = { revision: 9, memberKeyVersion: 1, payload: `sealed:${btoa('{"version":2}')}` };
    Object.assign(stored, newer);
    const usage = new EntryUsage(browserStorage());
    usage.open(session()); usage.remember("v", "a");
    await expect(usage.sync()).rejects.toThrow();
    expect(stored).toEqual(newer);
  });

  it("discards an answer that arrives after a lock", async () => {
    const { session } = server();
    let answer!: (value: Awaited<ReturnType<EntryUsageSession["pull"]>>) => void;
    const current = { ...session(), pull: () => new Promise<Awaited<ReturnType<EntryUsageSession["pull"]>>>((resolve) => { answer = resolve; }) };
    const usage = new EntryUsage(browserStorage());
    usage.open(current); usage.remember("v", "a");
    const running = usage.sync();
    await settle();
    usage.close();
    answer({ revision: 0, memberKeyVersion: null, payload: null });
    await running;
    expect(current.push).not.toHaveBeenCalled();
  });

  it("keeps accounts apart and forgets a removed one", async () => {
    const storage = browserStorage(), usage = new EntryUsage(storage);
    usage.open(server().session("api:one")); await usage.ready();
    usage.remember("v", "a"); await settle();
    usage.open(server().session("api:two")); await usage.ready();
    expect(usage.rank("v", "a")).toBe(-1);
    await usage.forget("api:one");
    expect(storage.data[ENTRY_USAGE_KEY]).toEqual([]);
  });

  it("keeps the 500 most recent entries", async () => {
    let now = 0;
    const usage = new EntryUsage(undefined, () => ++now);
    for (let index = 0; index <= 500; index++) usage.remember("v", String(index));
    expect(usage.rank("v", "0")).toBe(-1);
    expect(usage.rank("v", "1")).toBeGreaterThan(-1);
  });
});
