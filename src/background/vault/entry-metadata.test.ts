import { describe, expect, it } from "vitest";

import {
  ENTRY_TYPE_CREDENTIAL,
  ENTRY_TYPE_PASSKEY,
  entriesForTab,
  popupEntriesForTab,
  relatedEntriesForTab,
  searchEntries,
  type EntryMetadata,
} from "./entry-metadata";

function meta(over: Partial<EntryMetadata> & Pick<EntryMetadata, "id" | "name">): EntryMetadata {
  return {
    vaultId: "v1",
    vaultName: "Personal",
    type: ENTRY_TYPE_CREDENTIAL,
    updatedAt: "2026-07-15T00:00:00Z",
    ...over,
  };
}

describe("entriesForTab", () => {
  const entries = [
    meta({ id: "a", name: "Example", urlDomain: "www.example.com" }),
    meta({ id: "b", name: "Other", urlDomain: "other.org" }),
    meta({ id: "c", name: "No domain" }),
  ];

  it("keeps only entries whose registered domain matches the tab", () => {
    const result = entriesForTab(entries, "https://www.example.com/login");
    expect(result.map((e) => e.id)).toEqual(["a"]);
  });

  it("returns nothing without a tab url", () => {
    expect(entriesForTab(entries, null)).toEqual([]);
  });

  it("discovers sibling hosts separately without widening exact matches", () => {
    const related = [
      ...entries,
      meta({ id: "sibling", name: "Sibling", urlDomain: "account.example.com" }),
    ];
    expect(entriesForTab(related, "https://www.example.com/login").map((entry) => entry.id))
      .toEqual(["a"]);
    expect(relatedEntriesForTab(related, "https://www.example.com/login").map((entry) => entry.id))
      .toEqual(["sibling"]);
  });
});

describe("popupEntriesForTab", () => {
  const entries = [
    meta({ id: "login", name: "Login", urlDomain: "example.com" }),
    meta({ id: "passkey", name: "Passkey", type: ENTRY_TYPE_PASSKEY, urlDomain: "example.com" }),
    meta({ id: "suffix", name: "Public suffix", type: ENTRY_TYPE_PASSKEY, urlDomain: "github.io" }),
  ];

  it.each([
    ["https://example.com/login", ["login", "passkey"]],
    ["https://accounts.example.com/login", ["passkey"]],
    ["http://accounts.example.com/login", []],
    ["https://notexample.com/", []],
    ["https://example.com.evil.net/", []],
    ["https://tenant.github.io/", []],
    [null, []],
  ])("on %s lists %j", (url, ids) => {
    expect(popupEntriesForTab(entries, url).map((entry) => entry.id)).toEqual(ids);
  });

  it("does not widen a passkey to a parent of its rpId", () => {
    const passkey = meta({ id: "p", name: "P", type: ENTRY_TYPE_PASSKEY, urlDomain: "accounts.example.com" });
    expect(popupEntriesForTab([passkey], "https://example.com/")).toEqual([]);
    expect(popupEntriesForTab([passkey], "https://www.example.com/")).toEqual([]);
  });
});

describe("searchEntries", () => {
  const entries = [
    meta({ id: "a", name: "GitHub", username: "octocat@example.com", urlDomain: "github.com" }),
    meta({ id: "b", name: "GitLab", urlDomain: "gitlab.com" }),
    meta({ id: "c", name: "Bank", urlDomain: "mybank.example" }),
  ];

  it("matches on name (case-insensitive)", () => {
    expect(searchEntries(entries, "git").map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("matches on domain", () => {
    expect(searchEntries(entries, "mybank").map((e) => e.id)).toEqual(["c"]);
  });

  it("matches on the username opened from MemberIndex", () => {
    expect(searchEntries(entries, "octocat").map((e) => e.id)).toEqual(["a"]);
  });

  it("returns everything sorted by name for an empty query", () => {
    expect(searchEntries(entries, "  ").map((e) => e.name)).toEqual(["Bank", "GitHub", "GitLab"]);
  });
});
