import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ keys: {} as object | null, passwords: {} as Record<string, string>, submittedDomain: "accounts.example.test" }));
vi.mock("../config/server-runtime", () => ({ serverConfig: { apiUrl: "https://api.example.test" } }));
vi.mock("../session/runtime", () => ({ sessionManager: {
  getKeys: () => mocks.keys, hooks: { onUnlocked: vi.fn(), onLocked: vi.fn() },
} }));
vi.mock("./runtime", () => ({ protocol2Client: {}, vaultData: {
  getMetadata: async () => [{ vaultId: "v", id: "filled", username: "ada", urlDomain: "accounts.example.test" },
    { vaultId: "v", id: "submitted", username: "ada", urlDomain: mocks.submittedDomain }],
  revealEntry: async (_vaultId: string, id: string) => ({ entryType: "credential", content: { username: "ada", password: mocks.passwords[id] } }),
} }));

import { inlineAutofillRecency, rememberSubmittedLogin } from "./inline-recency-runtime";

const url = "https://accounts.example.test/login";

describe("submitted login usage", () => {
  beforeEach(() => {
    inlineAutofillRecency.clear();
    mocks.keys = {};
    mocks.submittedDomain = "accounts.example.test";
    mocks.passwords = { filled: "same", submitted: "same" };
    inlineAutofillRecency.rememberForTab(7, url, "v", "filled");
  });

  it("counts the submit for the filled copy when both Entries hold the same login", async () => {
    inlineAutofillRecency.remember("v", "other-tab");
    await rememberSubmittedLogin(7, url, "v", "submitted");
    expect(inlineAutofillRecency.rank("v", "filled")).toBeGreaterThan(inlineAutofillRecency.rank("v", "other-tab"));
    expect(inlineAutofillRecency.rank("v", "submitted")).toBe(-1);
  });

  it("prefers the submitted Entry when the filled copy has an outdated password", async () => {
    mocks.passwords.filled = "outdated";
    await rememberSubmittedLogin(7, url, "v", "submitted");
    expect(inlineAutofillRecency.rank("v", "submitted")).toBeGreaterThan(-1);
    expect(inlineAutofillRecency.preferredForTab(7, url)).toMatchObject({ entryId: "submitted" });
  });

  it("never lets a typed login authorize automatic fill on a related host", async () => {
    mocks.passwords.filled = "outdated";
    mocks.submittedDomain = "login.example.test";
    await rememberSubmittedLogin(7, url, "v", "submitted");
    expect(inlineAutofillRecency.rank("v", "submitted")).toBeGreaterThan(-1);
    expect(inlineAutofillRecency.preferredForTab(7, url)).toMatchObject({ entryId: "filled" });
  });

  it("records nothing while locked", async () => {
    mocks.keys = null;
    mocks.passwords.filled = "outdated";
    await rememberSubmittedLogin(7, url, "v", "submitted");
    expect(inlineAutofillRecency.rank("v", "submitted")).toBe(-1);
  });
});
