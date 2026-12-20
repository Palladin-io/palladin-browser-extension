import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ keys: {} as object | null, passwords: {} as Record<string, string> }));
vi.mock("../config/server-runtime", () => ({ serverConfig: { apiUrl: "https://api.example.test" } }));
vi.mock("../session/runtime", () => ({ sessionManager: {
  getKeys: () => mocks.keys, hooks: { onUnlocked: vi.fn(), onLocked: vi.fn() },
} }));
vi.mock("./runtime", () => ({ vaultData: {
  getMetadata: async () => [{ vaultId: "v", id: "filled", username: "ada" }, { vaultId: "v", id: "submitted", username: "ada" }],
  revealEntry: async (_vaultId: string, id: string) => ({ entryType: "credential", content: { username: "ada", password: mocks.passwords[id] } }),
} }));

import { inlineAutofillRecency, rememberSubmittedLogin } from "./inline-recency-runtime";

const url = "https://accounts.example.test/login";

describe("submitted login usage", () => {
  beforeEach(() => {
    inlineAutofillRecency.clear();
    mocks.keys = {};
    mocks.passwords = { filled: "same", submitted: "same" };
    inlineAutofillRecency.rememberForTab(7, url, "v", "filled");
  });

  it("keeps the filled copy when both Entries hold the same login", async () => {
    await rememberSubmittedLogin(7, url, "v", "submitted");
    expect(inlineAutofillRecency.rank("v", "submitted")).toBe(-1);
  });

  it("prefers the submitted Entry when the filled copy has an outdated password", async () => {
    mocks.passwords.filled = "outdated";
    await rememberSubmittedLogin(7, url, "v", "submitted");
    expect(inlineAutofillRecency.rank("v", "submitted")).toBe(0);
  });

  it("records nothing while locked", async () => {
    mocks.keys = null;
    mocks.passwords.filled = "outdated";
    await rememberSubmittedLogin(7, url, "v", "submitted");
    expect(inlineAutofillRecency.rank("v", "submitted")).toBe(-1);
  });
});
