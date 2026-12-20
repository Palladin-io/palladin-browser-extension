import { describe, expect, it } from "vitest";

import { ENTRY_USAGE_KEY, EntryUsage } from "./entry-usage";

function memory(initial: unknown = undefined) {
  const data: Record<string, unknown> = initial === undefined ? {} : { [ENTRY_USAGE_KEY]: initial };
  return { data, get: async () => structuredClone(data), set: async (values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); } };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("entry usage order", () => {
  it("persists only opaque IDs, most recent last and without duplicates", async () => {
    const storage = memory();
    const usage = new EntryUsage(storage);
    usage.open("api:user");
    usage.remember("v", "a"); usage.remember("v", "b"); usage.remember("v", "a");
    await settle();
    expect(storage.data[ENTRY_USAGE_KEY]).toEqual([{ profileId: "api:user",
      entries: [{ vaultId: "v", entryId: "b" }, { vaultId: "v", entryId: "a" }] }]);
  });

  it("ranks a use made while the stored order is still loading above it", async () => {
    const usage = new EntryUsage(memory([{ profileId: "api:user", entries: [{ vaultId: "v", entryId: "a" }, { vaultId: "v", entryId: "b" }] }]));
    usage.open("api:user");
    usage.remember("v", "a");
    await usage.ready();
    expect(usage.rank("v", "a")).toBeGreaterThan(usage.rank("v", "b"));
  });

  it("keeps accounts apart, exposes nothing while closed and forgets a removed account", async () => {
    const storage = memory();
    const usage = new EntryUsage(storage);
    usage.open("api:one"); usage.remember("v", "a"); usage.close();
    expect(usage.rank("v", "a")).toBe(-1);
    usage.open("api:two"); await usage.ready();
    expect(usage.rank("v", "a")).toBe(-1);
    usage.open("api:one"); await usage.ready();
    expect(usage.rank("v", "a")).toBe(0);
    await usage.forget("api:one");
    expect(storage.data[ENTRY_USAGE_KEY]).toEqual([]);
  });

  it("ignores malformed storage", async () => {
    const usage = new EntryUsage(memory([null, { profileId: "api:user", entries: [1, { vaultId: "v" }, { vaultId: "v", entryId: "a" }] }]));
    usage.open("api:user"); await usage.ready();
    expect(usage.rank("v", "a")).toBe(0);
  });
});
