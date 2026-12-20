import { describe, expect, it, vi } from "vitest";
import type { MemberSecretV1 } from "@palladin/crypto";

import type { FillField, FillOutcome } from "@shared/messaging";

import {
  dispatchVaultCommand,
  fillInlineSelectedEntry,
  isVaultCommand,
  type ActiveTab,
  type VaultCommandDeps,
} from "./commands";
import type { EntryMetadata } from "./entry-metadata";
import { VaultDataError } from "./errors";

const HTTPS_MATCH = "https://example.com/login";

interface Harness {
  deps: VaultCommandDeps;
  sendFill: ReturnType<typeof vi.fn>;
  openLoginTab: ReturnType<typeof vi.fn>;
  arm: ReturnType<typeof vi.fn<() => void>>;
  revealEntry: ReturnType<typeof vi.fn>;
}

type TestTab = Omit<Extract<ActiveTab, { browserDocumentId: string }>, "documentId" | "browserDocumentId"> & {
  readonly documentId?: string;
  readonly browserDocumentId?: string;
};

interface CommandWorld {
  readonly metadata: EntryMetadata[];
  readonly secrets: Map<string, MemberSecretV1>;
}

const COMMON_SECRET = {
  schema: "palladin.member-secret.v1",
  agentLabel: null,
  discoverable: false,
  description: null,
  icon: null,
  color: null,
  agentFieldAccess: {},
} as const;

function buildVaultWorld(): CommandWorld {
  const credential: MemberSecretV1 = {
    ...COMMON_SECRET,
    entryType: "credential",
    memberLabel: "Example login",
    content: {
      username: "ada@example.com",
      password: "s3cr3t-p@ss",
      url: "https://example.com/login",
      urlDomain: "example.com",
      totp: {
        secret: "JBSWY3DPEHPK3PXP",
        algorithm: "SHA1",
        digits: 6,
        period: 30,
        issuer: "Palladin",
        account: "me",
      },
      notes: null,
      customFields: [],
    },
  };
  const key: MemberSecretV1 = {
    ...COMMON_SECRET,
    entryType: "key",
    memberLabel: "API key",
    content: { value: "sk-key-value-xyz", notes: null, customFields: [] },
  };
  return {
    metadata: [
      {
        id: "entry-cred",
        vaultId: "vault-1",
        vaultName: "Personal",
        name: "Example login",
        type: 1,
        urlDomain: "example.com",
        updatedAt: "2026-07-15T00:00:00Z",
      },
      {
        id: "entry-key",
        vaultId: "vault-1",
        vaultName: "Personal",
        name: "API key",
        type: 0,
        updatedAt: "2026-07-15T00:00:00Z",
      },
    ],
    secrets: new Map<string, MemberSecretV1>([
      ["entry-cred", credential],
      ["entry-key", key],
    ]),
  };
}

async function makeHarness(
  world: CommandWorld,
  tab: TestTab | null,
  fillOutcome: FillOutcome = { ok: true },
): Promise<Harness> {
  const sendFill = vi.fn(
    (_target: ActiveTab, _expectedDomain: string | null, _fields: readonly FillField[]): Promise<FillOutcome> =>
      Promise.resolve(fillOutcome),
  );
  const arm = vi.fn<() => void>();
  const resolvedTab = tab === null
    ? null
    : {
        ...tab,
        documentId: tab.documentId ?? "document-1",
        browserDocumentId: tab.browserDocumentId ?? "browser-document-1",
      };
  const openLoginTab = vi.fn(async () => resolvedTab);
  const revealEntry = vi.fn(async (_vaultId: string, entryId: string) => {
    const secret = world.secrets.get(entryId);
    if (secret === undefined) throw new Error("missing fixture");
    return secret;
  });
  const deps: VaultCommandDeps = {
    data: {
      refresh: async () => world.metadata,
      refreshIfStale: async () => world.metadata,
      clearCache: async () => undefined,
      getMetadata: async () => world.metadata,
      revealEntry,
    },
    getActiveTab: () => Promise.resolve(resolvedTab),
    openLoginTab,
    sendFill,
    clipboard: { available: true, arm },
    now: () => 0,
  };
  return { deps, sendFill, openLoginTab, arm, revealEntry };
}

describe("vault/list", () => {
  it("returns for-site matches and the full corpus with the site info", async () => {
    const world = await buildVaultWorld();
    const { deps } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });

    const result = await dispatchVaultCommand(deps, { type: "vault/list" });
    if (!("list" in result) || !result.ok) throw new Error("expected a list");

    expect(result.list.site).toEqual({ domain: "example.com", secure: true });
    expect(result.list.forSite.map((e) => e.id)).toEqual(["entry-cred"]);
    expect(result.list.all.map((e) => e.id).sort()).toEqual(["entry-cred", "entry-key"]);
  });

  it("lists the last used login first for the current site", async () => {
    const { InMemoryInlineAutofillRecency } = await import("./inline-runtime");
    const { deps } = await makeHarness(await buildVaultWorld(), { id: 1, url: HTTPS_MATCH });
    const credential = (await deps.data.getMetadata()).find((entry) => entry.id === "entry-cred")!;
    const used = { ...credential, id: "entry-used", name: "zzz" };
    const inlineRecency = new InMemoryInlineAutofillRecency();
    inlineRecency.remember(used.vaultId, used.id);
    const data = Object.assign(Object.create(deps.data), { getMetadata: async () => [credential, used] }) as typeof deps.data;
    const result = await dispatchVaultCommand({ ...deps, inlineRecency, data }, { type: "vault/list" });
    expect(result).toMatchObject({ list: { forSite: [{ id: "entry-used" }, { id: "entry-cred" }] } });
  });

  it("uses the freshness-aware refresh path for a UI sync", async () => {
    const world = await buildVaultWorld();
    const { deps } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });
    const refresh = vi.spyOn(deps.data, "refresh");
    const refreshIfStale = vi.spyOn(deps.data, "refreshIfStale");

    const result = await dispatchVaultCommand(deps, { type: "vault/sync" });

    expect(result.ok).toBe(true);
    expect(refreshIfStale).toHaveBeenCalledWith(15 * 60_000);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("vault/fill gates", () => {
  it("does not decrypt a legacy Firefox fill without a session fence", async () => {
    const h = await makeHarness(buildVaultWorld(), null);
    h.deps.getActiveTab = async () => ({ id: 7, url: HTTPS_MATCH, documentId: "a".repeat(32),
      documentTransport: "legacy-firefox-port", legacyFirefoxRouteId: "route" });
    const result = await dispatchVaultCommand(h.deps, { type: "vault/fill", vaultId: "vault-1", entryId: "entry-cred" });
    expect(result).toEqual({ ok: true, fill: { status: "blocked", reason: "locked" } });
    expect(h.revealEntry).not.toHaveBeenCalled(); expect(h.sendFill).not.toHaveBeenCalled();
  });
  it("rejects a legacy Firefox fill when the session changes while decrypting", async () => {
    const world = buildVaultWorld(), h = await makeHarness(world, null);
    h.deps.getActiveTab = async () => ({ id: 7, url: HTTPS_MATCH, documentId: "a".repeat(32),
      documentTransport: "legacy-firefox-port", legacyFirefoxRouteId: "route" });
    let current = true;
    h.deps.captureFillSession = () => () => { if (!current) throw new VaultDataError("locked", "Session changed"); };
    h.revealEntry.mockImplementationOnce(async () => { current = false; return world.secrets.get("entry-cred")!; });
    const result = await dispatchVaultCommand(h.deps, { type: "vault/fill", vaultId: "vault-1", entryId: "entry-cred" });
    expect(result).toEqual({ ok: true, fill: { status: "blocked", reason: "locked" } });
    expect(h.sendFill).not.toHaveBeenCalled();
  });
  it("fills a credential when the tab matches over https", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, { id: 7, url: HTTPS_MATCH });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-cred",
    });
    expect(result).toEqual({ ok: true, fill: { status: "filled" } });
    // Username + password handed over — password last.
    const [target, expectedDomain, fields] = sendFill.mock.calls[0];
    expect(target).toEqual({
      id: 7,
      url: HTTPS_MATCH,
      documentId: "document-1",
      browserDocumentId: "browser-document-1",
    });
    expect(expectedDomain).toBe("example.com");
    expect(fields).toEqual([
      { kind: "username", value: "ada@example.com" },
      { kind: "password", value: "s3cr3t-p@ss" },
    ]);
  });

  it("blocks on a domain mismatch and never decrypts", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, { id: 1, url: "https://evil.com/login" });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-cred",
    });
    expect(result).toEqual({ ok: true, fill: { status: "blocked", reason: "domain-mismatch" } });
    expect(sendFill).not.toHaveBeenCalled();
  });

  it("allows a one-shot related-host inline choice and keeps the final DOM gate exact", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, {
      id: 7,
      url: "https://accounts.example.com/login",
    });

    expect(await fillInlineSelectedEntry(
      deps,
      {
        id: 7,
        url: "https://accounts.example.com/login",
        documentId: "document-1",
        browserDocumentId: "browser-document-1",
      },
      "vault-1",
      "entry-cred",
      "related",
      "login-1",
      "manual",
    )).toEqual({ status: "filled" });
    expect(sendFill).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://accounts.example.com/login" }),
      "accounts.example.com",
      expect.any(Array),
      false,
      "login-1",
      undefined,
      "manual",
    );
  });

  it("fills a tab continuation automatically but never a bare automatic related scope", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, { id: 7, url: "https://accounts.example.com/password" });
    const tab = { id: 7, url: "https://accounts.example.com/password", documentId: "document-1", browserDocumentId: "browser-document-1" };
    expect(await fillInlineSelectedEntry(deps, tab, "vault-1", "entry-cred", "related", "login-1", "automatic"))
      .toEqual({ status: "blocked", reason: "domain-mismatch" });
    expect(sendFill).not.toHaveBeenCalled();
    expect(await fillInlineSelectedEntry(deps, tab, "vault-1", "entry-cred", "tab-continuation", "login-1", "automatic"))
      .toEqual({ status: "filled" });
    expect(sendFill).toHaveBeenCalledWith(expect.objectContaining({ url: tab.url }), "accounts.example.com",
      expect.any(Array), false, "login-1", undefined, "automatic");
  });

  it("never lets a tab continuation cross a registrable-domain boundary", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill, revealEntry } = await makeHarness(world, { id: 7, url: "https://evil.test/password" });
    expect(await fillInlineSelectedEntry(deps, { id: 7, url: "https://evil.test/password", documentId: "document-1",
      browserDocumentId: "browser-document-1" }, "vault-1", "entry-cred", "tab-continuation", "login-1", "automatic"))
      .toEqual({ status: "blocked", reason: "domain-mismatch" });
    expect(revealEntry).not.toHaveBeenCalled();
    expect(sendFill).not.toHaveBeenCalled();
  });

  it("never lets related-host consent cross a registrable-domain boundary", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill, revealEntry } = await makeHarness(world, {
      id: 7,
      url: "https://evil.test/login",
    });

    expect(await fillInlineSelectedEntry(
      deps,
      {
        id: 7,
        url: "https://evil.test/login",
        documentId: "document-1",
        browserDocumentId: "browser-document-1",
      },
      "vault-1",
      "entry-cred",
      "related",
      "login-1",
      "manual",
    )).toEqual({ status: "blocked", reason: "domain-mismatch" });
    expect(revealEntry).not.toHaveBeenCalled();
    expect(sendFill).not.toHaveBeenCalled();
  });

  it("blocks when latest decrypt moved the credential off the cached host", async () => {
    const world = await buildVaultWorld();
    const current = world.secrets.get("entry-cred");
    if (!current || current.entryType !== "credential") throw new Error("expected credential");
    world.secrets.set("entry-cred", {
      ...current,
      content: {
        ...current.content,
        url: "https://login.other.test",
        urlDomain: "login.other.test",
      },
    });
    const { deps, sendFill } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });

    expect(await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-cred",
    })).toEqual({ ok: true, fill: { status: "blocked", reason: "domain-mismatch" } });
    expect(sendFill).not.toHaveBeenCalled();
  });

  it("blocks a non-https page", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, { id: 1, url: "http://example.com/login" });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-cred",
    });
    expect(result).toEqual({ ok: true, fill: { status: "blocked", reason: "insecure-page" } });
    expect(sendFill).not.toHaveBeenCalled();
  });

  it("blocks a non-credential entry", async () => {
    const world = await buildVaultWorld();
    // Give the KEY entry a matching domain so only the type gate can block it.
    world.metadata[1] = { ...world.metadata[1]!, urlDomain: "example.com" };
    const { deps } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-key",
    });
    expect(result).toEqual({ ok: true, fill: { status: "blocked", reason: "not-fillable" } });
  });

  it("surfaces no-form when the page has no login form", async () => {
    const world = await buildVaultWorld();
    const { deps } = await makeHarness(world, { id: 1, url: HTTPS_MATCH }, {
      ok: false,
      reason: "no-form",
    });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-cred",
    });
    expect(result).toEqual({ ok: true, fill: { status: "no-form" } });
  });

  it("fails closed when the prepared credential document changes before the DOM write", async () => {
    const world = buildVaultWorld();
    const { deps } = await makeHarness(world, { id: 1, url: HTTPS_MATCH }, {
      ok: false,
      reason: "target-changed",
    });

    expect(await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-cred",
    })).toEqual({ ok: true, fill: { status: "blocked", reason: "target-changed" } });
  });

  it("blocks with no active tab", async () => {
    const world = await buildVaultWorld();
    const { deps } = await makeHarness(world, null);

    const result = await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "entry-cred",
    });
    expect(result).toEqual({ ok: true, fill: { status: "blocked", reason: "no-active-tab" } });
  });

  it("fills the current exact login form without opening a duplicate tab", async () => {
    const world = buildVaultWorld();
    const { deps, openLoginTab, sendFill } = await makeHarness(world, {
      id: 12,
      url: "https://example.com/sign-in",
      documentId: "login-document",
      browserDocumentId: "browser-login-document",
    });

    expect(await dispatchVaultCommand(deps, {
      type: "vault/login",
      vaultId: "vault-1",
      entryId: "entry-cred",
    })).toEqual({ ok: true, fill: { status: "filled" } });
    expect(openLoginTab).not.toHaveBeenCalled();
    expect(sendFill).toHaveBeenCalledWith(
      expect.objectContaining({ id: 12, documentId: "login-document" }),
      "example.com",
      [
        { kind: "username", value: "ada@example.com" },
        { kind: "password", value: "s3cr3t-p@ss" },
      ],
      true,
    );
  });

  it("opens the credential host when the current page does not match", async () => {
    const world = buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, {
      id: 7,
      url: "https://unrelated.test/",
    });
    const opened = {
      id: 12,
      url: "https://example.com/sign-in",
      documentId: "login-document",
      browserDocumentId: "browser-login-document",
    };
    const openLoginTab = vi.fn(async () => opened);
    deps.openLoginTab = openLoginTab;

    expect(await dispatchVaultCommand(deps, {
      type: "vault/login",
      vaultId: "vault-1",
      entryId: "entry-cred",
    })).toEqual({ ok: true, fill: { status: "filled" } });
    expect(openLoginTab).toHaveBeenCalledWith("https://example.com/");
    expect(sendFill).toHaveBeenCalledWith(
      opened,
      "example.com",
      expect.any(Array),
      true,
    );
  });

  it("opens the saved login URL when the current exact page has no login form", async () => {
    const world = buildVaultWorld();
    const { deps, sendFill, openLoginTab } = await makeHarness(world, {
      id: 12,
      url: "https://example.com/account",
    });
    sendFill
      .mockResolvedValueOnce({ ok: false, reason: "no-form" })
      .mockResolvedValueOnce({ ok: true });

    expect(await dispatchVaultCommand(deps, {
      type: "vault/login",
      vaultId: "vault-1",
      entryId: "entry-cred",
    })).toEqual({ ok: true, fill: { status: "filled" } });
    expect(openLoginTab).toHaveBeenCalledWith("https://example.com/login");
    expect(sendFill).toHaveBeenCalledTimes(2);
  });

  it("opens the saved Podketo login path after the live storefront reports no form", async () => {
    const world = buildVaultWorld();
    world.metadata[0] = { ...world.metadata[0]!, urlDomain: "podketo.pl" };
    const saved = world.secrets.get("entry-cred")!;
    if (saved.entryType !== "credential") throw new Error("credential fixture");
    world.secrets.set("entry-cred", { ...saved, content: { ...saved.content,
      url: "https://podketo.pl/pl/signin.html", urlDomain: "podketo.pl" } });
    const { deps, sendFill, openLoginTab } = await makeHarness(world, { id: 12, url: "https://podketo.pl/" });
    // The observed homepage has search/newsletter only; the native pair is at signin.
    sendFill.mockImplementation(async target => target.url === "https://podketo.pl/pl/signin.html"
      ? { ok: true } : { ok: false, reason: "no-form" });
    openLoginTab.mockImplementation(async url => ({ id: 13, url,
      documentId: "signin-document", browserDocumentId: "browser-signin-document" }));
    expect(await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" }))
      .toEqual({ ok: true, fill: { status: "filled" } });
    expect(openLoginTab).toHaveBeenCalledExactlyOnceWith("https://podketo.pl/pl/signin.html");
    expect(sendFill).toHaveBeenLastCalledWith(expect.objectContaining({ id: 13, documentId: "signin-document" }),
      "podketo.pl", expect.any(Array), true);
  });

  it.each([
    "http://example.com/login", "https://www.example.com/login", "https://evil.test/login",
    "https://example.com:444/login", "https://user:password@example.com/login", "javascript:alert(1)", "/login",
  ])("does not navigate to an unsafe saved login URL: %s", async url => {
    const world = buildVaultWorld();
    const secret = world.secrets.get("entry-cred")!;
    if (secret.entryType !== "credential") throw new Error("credential fixture");
    world.secrets.set("entry-cred", { ...secret, content: { ...secret.content, url } });
    const { deps, openLoginTab } = await makeHarness(world, { id: 12, url: "https://example.com/" }, { ok: false, reason: "no-form" });
    expect(await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" }))
      .toEqual({ ok: true, fill: { status: "blocked", reason: "domain-mismatch" } });
    expect(openLoginTab).not.toHaveBeenCalled();
  });

  it("preserves the saved path, query and fragment on the same bound origin", async () => {
    const world = buildVaultWorld();
    const secret = world.secrets.get("entry-cred")!;
    if (secret.entryType !== "credential") throw new Error("credential fixture");
    const url = "https://example.com/pl/signin.html?continue=account#login";
    world.secrets.set("entry-cred", { ...secret, content: { ...secret.content, url } });
    const { deps, openLoginTab, sendFill } = await makeHarness(world, { id: 12, url: "https://example.com/" });
    sendFill.mockResolvedValueOnce({ ok: false, reason: "no-form" });
    await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" });
    expect(openLoginTab).toHaveBeenCalledExactlyOnceWith(url);
  });

  it.each(["https://www.example.com/login", "https://example.com:444/login", "http://example.com/login"])(
    "rejects a saved-path redirect to a different origin: %s", async redirectedUrl => {
      const { deps, openLoginTab, sendFill, revealEntry } = await makeHarness(buildVaultWorld(),
        { id: 12, url: "https://example.com/" }, { ok: false, reason: "no-form" });
      openLoginTab.mockResolvedValue({ id: 13, url: redirectedUrl, documentId: "redirect", browserDocumentId: "redirect-browser" });
      expect(await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" }))
        .toEqual({ ok: true, fill: { status: "blocked", reason: "domain-mismatch" } });
      expect(sendFill).toHaveBeenCalledTimes(1);
      expect(revealEntry).toHaveBeenCalledTimes(2);
    });

  it("does not deliver retained plaintext when the session locks during saved-path navigation", async () => {
    const { deps, openLoginTab, sendFill, revealEntry } = await makeHarness(buildVaultWorld(),
      { id: 12, url: "https://example.com/" }, { ok: false, reason: "no-form" });
    openLoginTab.mockImplementation(async () => {
      revealEntry.mockRejectedValue(new VaultDataError("locked", "Synthetic locked session"));
      return { id: 13, url: HTTPS_MATCH, documentId: "login", browserDocumentId: "login-browser" };
    });
    expect(await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" }))
      .toEqual({ ok: true, fill: { status: "blocked", reason: "locked" } });
    expect(sendFill).toHaveBeenCalledTimes(1);
  });

  it("keeps the host fallback for an entry without a URL and avoids retrying the same page", async () => {
    const world = buildVaultWorld();
    const secret = world.secrets.get("entry-cred")!;
    if (secret.entryType !== "credential") throw new Error("credential fixture");
    world.secrets.set("entry-cred", { ...secret, content: { ...secret.content, url: null } });
    const { deps, openLoginTab } = await makeHarness(world, { id: 12, url: "https://example.com/" }, { ok: false, reason: "no-form" });
    expect(await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" }))
      .toEqual({ ok: true, fill: { status: "no-form" } });
    expect(openLoginTab).not.toHaveBeenCalled();
    deps.getActiveTab = async () => ({ id: 12, url: "https://example.com/account", documentId: "account", browserDocumentId: "browser-account" });
    await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" });
    expect(openLoginTab).toHaveBeenCalledExactlyOnceWith("https://example.com/");
  });

  it("does not turn a changed target into a new login navigation", async () => {
    const { deps, openLoginTab, revealEntry } = await makeHarness(buildVaultWorld(),
      { id: 12, url: HTTPS_MATCH }, { ok: false, reason: "target-changed" });
    expect(await dispatchVaultCommand(deps, { type: "vault/login", vaultId: "vault-1", entryId: "entry-cred" }))
      .toEqual({ ok: true, fill: { status: "blocked", reason: "target-changed" } });
    expect(openLoginTab).not.toHaveBeenCalled();
    expect(revealEntry).toHaveBeenCalledTimes(1);
  });

  it("does not decrypt when login navigation lands on another host", async () => {
    const world = buildVaultWorld();
    const { deps, revealEntry, sendFill } = await makeHarness(world, null);
    deps.openLoginTab = vi.fn(async () => ({
      id: 12,
      url: "https://evil.example.net/",
      documentId: "evil-document",
      browserDocumentId: "browser-evil-document",
    }));

    expect(await dispatchVaultCommand(deps, {
      type: "vault/login",
      vaultId: "vault-1",
      entryId: "entry-cred",
    })).toEqual({ ok: true, fill: { status: "blocked", reason: "domain-mismatch" } });
    expect(revealEntry).not.toHaveBeenCalled();
    expect(sendFill).not.toHaveBeenCalled();
  });
});

describe("credit card commands", () => {
  it("binds an explicitly selected card fill to the exact live HTTPS host", async () => {
    const sendFill = vi.fn(async (): Promise<FillOutcome> => ({ ok: true }));
    const deps: VaultCommandDeps = {
      data: {
        refresh: async () => [],
        refreshIfStale: async () => [],
        clearCache: async () => undefined,
        getMetadata: async () => [{
          id: "card-1",
          vaultId: "vault-1",
          vaultName: "Personal",
          name: "Personal card",
          type: 3,
          updatedAt: "2026-08-16T12:00:00Z",
        }],
        revealEntry: async () => ({
          schema: "palladin.member-secret.v1",
          entryType: "creditCard",
          memberLabel: "Personal card",
          agentLabel: null,
          discoverable: false,
          description: null,
          icon: null,
          color: null,
          agentFieldAccess: {},
          content: {
            cardholderName: "Ada Lovelace",
            cardNumber: "4111111111111111",
            cvv: "012",
            expiryMonth: "08",
            expiryYear: "2030",
            billingAddress: "12 Computing Lane",
            notes: null,
            customFields: [],
          },
        }),
      },
      getActiveTab: async () => ({
        id: 7,
        url: "https://checkout.shop.test/pay",
        documentId: "checkout-document",
        browserDocumentId: "browser-checkout-document",
      }),
      openLoginTab: async () => null,
      sendFill,
      clipboard: { available: true, arm: vi.fn() },
    };

    expect(await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "card-1",
    })).toEqual({ ok: true, fill: { status: "filled" } });
    expect(sendFill).toHaveBeenCalledWith({
      id: 7,
      url: "https://checkout.shop.test/pay",
      documentId: "checkout-document",
      browserDocumentId: "browser-checkout-document",
    }, "checkout.shop.test", [
      { kind: "cardholder", value: "Ada Lovelace" },
      { kind: "card-number", value: "4111111111111111" },
      { kind: "card-cvv", value: "012" },
      { kind: "card-expiry-month", value: "08" },
      { kind: "card-expiry-year", value: "2030" },
      { kind: "card-expiry", value: "08/30" },
      { kind: "billing-address", value: "12 Computing Lane" },
    ], false);
  });

  it("fails closed when the prepared card document changes before the DOM write", async () => {
    const world = buildVaultWorld();
    world.metadata.push({
      id: "card-1",
      vaultId: "vault-1",
      vaultName: "Personal",
      name: "Card",
      type: 3,
      updatedAt: "2026-08-16T12:00:00Z",
    });
    const card = {
      ...COMMON_SECRET,
      entryType: "creditCard",
      memberLabel: "Card",
      content: {
        cardholderName: "Ada",
        cardNumber: "4111111111111111",
        expiryMonth: "08",
        expiryYear: "2030",
        billingAddress: null,
        notes: null,
        customFields: [],
      },
    } as const satisfies MemberSecretV1;
    world.secrets.set("card-1", card);
    const { deps } = await makeHarness(world, {
      id: 7,
      url: "https://checkout.shop.test/pay",
    }, { ok: false, reason: "target-changed" });

    expect(await dispatchVaultCommand(deps, {
      type: "vault/fill",
      vaultId: "vault-1",
      entryId: "card-1",
    })).toEqual({ ok: true, fill: { status: "blocked", reason: "target-changed" } });
  });

  it("accepts only the reviewed card save fields", () => {
    const card = {
      label: "Personal card",
      cardholderName: "Ada Lovelace",
      cardNumber: "4111 1111 1111 1111",
      expiryMonth: "08",
      expiryYear: "2030",
      billingAddress: "12 Computing Lane",
      notes: "Primary",
    };
    expect(isVaultCommand({ type: "vault/entry-save", entry: { entryType: "creditCard", ...card } })).toBe(true);
    for (const cvv of ["012", "0123"]) {
      expect(isVaultCommand({ type: "vault/entry-save", entry: { entryType: "creditCard", ...card, cvv } })).toBe(true);
    }
    for (const cvv of ["", "12", "12345", "1a2", 123]) {
      expect(isVaultCommand({ type: "vault/entry-save", entry: { entryType: "creditCard", ...card, cvv } })).toBe(false);
    }
    expect(isVaultCommand({
      type: "vault/entry-save",
      entry: {
        entryType: "creditCard",
        ...card,
        customFields: [{ id: "custom:neutral_code", label: "CVV", type: "concealed", value: "123" }],
      },
    })).toBe(true);
    expect(isVaultCommand({
      type: "vault/entry-save",
      entry: { entryType: "creditCard", ...card, verificationCode: "123" },
    })).toBe(false);
    expect(isVaultCommand({
      type: "vault/entry-save",
      entry: { entryType: "creditCard", ...card, pin: "1234" },
    })).toBe(false);
  });
});

describe("generated secret actions", () => {
  it("fills only the password field on a secure active page", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, { id: 7, url: HTTPS_MATCH });
    const result = await dispatchVaultCommand(deps, { type: "vault/fill-generated", value: "new-secret" });
    expect(result).toEqual({ ok: true, fill: { status: "filled" } });
    expect(sendFill).toHaveBeenCalledWith(
      {
        id: 7,
        url: HTTPS_MATCH,
        documentId: "document-1",
        browserDocumentId: "browser-document-1",
      },
      null,
      [{ kind: "generated", value: "new-secret" }],
      false,
    );
  });

  it("fails closed when the prepared generated-fill document changes", async () => {
    const world = buildVaultWorld();
    const { deps } = await makeHarness(world, { id: 7, url: HTTPS_MATCH }, {
      ok: false,
      reason: "target-changed",
    });
    expect(await dispatchVaultCommand(deps, {
      type: "vault/fill-generated",
      value: "new-secret",
    })).toEqual({ ok: true, fill: { status: "blocked", reason: "target-changed" } });
  });

  it("blocks generated fill on an insecure page", async () => {
    const world = await buildVaultWorld();
    const { deps, sendFill } = await makeHarness(world, { id: 7, url: "http://example.com" });
    const result = await dispatchVaultCommand(deps, { type: "vault/fill-generated", value: "new-secret" });
    expect(result).toEqual({ ok: true, fill: { status: "blocked", reason: "insecure-page" } });
    expect(sendFill).not.toHaveBeenCalled();
  });

  it("arms clipboard clearing without receiving the generated value", async () => {
    const world = await buildVaultWorld();
    const { deps, arm } = await makeHarness(world, null);
    expect(await dispatchVaultCommand(deps, { type: "vault/clipboard-arm" })).toEqual({ ok: true, clipboardArmed: true });
    expect(arm).toHaveBeenCalledOnce();
  });
});

describe("vault/reveal + vault/totp", () => {
  it("rejects reveal and clipboard arming before decryption when timed wipe is unavailable", async () => {
    const world = buildVaultWorld();
    const { deps, revealEntry, arm } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });
    deps.clipboard = { available: false, arm };

    expect(await dispatchVaultCommand(deps, {
      type: "vault/reveal",
      vaultId: "vault-1",
      entryId: "entry-cred",
      field: "password",
    })).toEqual({
      ok: false,
      code: "bad-request",
      message: "Copy is unavailable on this browser",
    });
    expect(await dispatchVaultCommand(deps, { type: "vault/clipboard-arm" })).toEqual({
      ok: false,
      code: "bad-request",
      message: "Clipboard wipe is unavailable",
    });
    expect(revealEntry).not.toHaveBeenCalled();
    expect(arm).not.toHaveBeenCalled();
  });

  it("reveals a field and arms the clipboard wipe", async () => {
    const world = await buildVaultWorld();
    const { deps, arm } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/reveal",
      vaultId: "vault-1",
      entryId: "entry-cred",
      field: "password",
    });
    expect(result).toEqual({ ok: true, reveal: { value: "s3cr3t-p@ss" } });
    expect(arm).toHaveBeenCalledOnce();
  });

  it("reveals a username for an explicitly expanded extension group without touching clipboard", async () => {
    const world = await buildVaultWorld();
    const { deps, arm } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });
    deps.clipboard = { available: false, arm };

    expect(await dispatchVaultCommand(deps, {
      type: "vault/credential-username",
      vaultId: "vault-1",
      entryId: "entry-cred",
    })).toEqual({ ok: true, credentialUsername: { value: "ada@example.com" } });
    expect(arm).not.toHaveBeenCalled();
  });

  it("computes a TOTP code on demand without arming the clipboard", async () => {
    const world = await buildVaultWorld();
    const { deps, arm } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/totp",
      vaultId: "vault-1",
      entryId: "entry-cred",
    });
    if (!("totp" in result) || !result.ok) throw new Error("expected a totp view");
    expect(result.totp).not.toBeNull();
    expect(result.totp?.code).toMatch(/^\d{6}$/);
    expect(result.totp?.period).toBe(30);
    expect(arm).not.toHaveBeenCalled();
  });

  it("returns null totp for an entry without a seed", async () => {
    const world = await buildVaultWorld();
    const { deps } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });

    const result = await dispatchVaultCommand(deps, {
      type: "vault/totp",
      vaultId: "vault-1",
      entryId: "entry-key",
    });
    expect(result).toEqual({ ok: true, totp: null });
  });
});

describe("isVaultCommand", () => {
  it("accepts well-formed commands and rejects malformed ones", () => {
    expect(isVaultCommand({ type: "vault/list" })).toBe(true);
    expect(isVaultCommand({ type: "vault/fill", vaultId: "v", entryId: "e" })).toBe(true);
    expect(isVaultCommand({ type: "vault/login", vaultId: "v", entryId: "e" })).toBe(true);
    expect(isVaultCommand({ type: "vault/reveal", vaultId: "v", entryId: "e", field: "password" })).toBe(true);
    expect(isVaultCommand({ type: "vault/credential-username", vaultId: "v", entryId: "e" })).toBe(true);
    expect(isVaultCommand({ type: "vault/reveal", vaultId: "v", entryId: "e", field: "bogus" })).toBe(false);
    expect(isVaultCommand({ type: "vault/fill", vaultId: "v" })).toBe(false);
    expect(isVaultCommand({ type: "vault/fill-generated", value: "secret" })).toBe(true);
    expect(isVaultCommand({ type: "vault/fill-generated", value: "" })).toBe(false);
    expect(isVaultCommand({
      type: "vault/entry-save",
      entry: { entryType: "key", label: "API key", value: "secret" },
    })).toBe(true);
    expect(isVaultCommand({
      type: "vault/entry-save",
      entry: { entryType: "key", label: "API key", value: "secret", extra: true },
    })).toBe(false);
    expect(isVaultCommand({
      type: "vault/entry-save",
      entry: { entryType: "script", label: "Script", source: "echo ok", interpreter: "powershell" },
    })).toBe(false);
    expect(isVaultCommand({ type: "vault/clipboard-arm" })).toBe(true);
    expect(isVaultCommand({ type: "session/status" })).toBe(false);
    expect(isVaultCommand(null)).toBe(false);
  });
});


describe("Entry deletion command boundary", () => {
  const command = { type: "vault/entry-delete", vaultId: "22222222-2222-4222-8222-222222222222", entryId: "33333333-3333-4333-8333-333333333333" } as const;
  it("accepts only scoped deletion commands", () => {
    expect(isVaultCommand(command)).toBe(true);
    for (const invalid of [
      { ...command, entryId: undefined }, { ...command, vaultId: "" },
      { ...command, entryId: 1 }, { ...command, vaultId: "../other" },
      { ...command, confirmed: true },
    ]) expect(isVaultCommand(invalid)).toBe(false);
  });
});


describe('manual Entry presentation boundary', () => {
  const entry = { entryType: 'key', label: 'Example', value: 'synthetic' };
  it.each(['vpn_key', 'public-asset:11111111-1111-4111-8111-111111111111'])('accepts a supported icon %s', icon => {
    expect(isVaultCommand({ type: 'vault/entry-save', entry: { ...entry, icon, color: '#60A5FA' } })).toBe(true);
  });
  it.each(['https://host.test/icon.png', 'data:image/svg+xml,test', 'blob:preview', '<svg/>', 'asset:other'])('rejects an unsupported icon %s', icon => {
    expect(isVaultCommand({ type: 'vault/entry-save', entry: { ...entry, icon } })).toBe(false);
  });
  it.each(['red', 'url(https://host.test)', '#xyz123', 123])('rejects invalid color %s', color => {
    expect(isVaultCommand({ type: 'vault/entry-save', entry: { ...entry, color } })).toBe(false);
  });
});

it('delivers only the current RFC TOTP code with an absolute expiration for an inline OTP request', async () => {
  const world = buildVaultWorld();
  const original = world.secrets.get('entry-cred')!;
  if (original.entryType !== 'credential') throw new Error('fixture');
  world.secrets.set('entry-cred', { ...original, content: { ...original.content, totp: {
    secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 8, period: 30, issuer: null, account: null,
  } } });
  const { deps, sendFill } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });
  deps.now = () => 59000;
  deps.captureFillSession = () => () => {};
  const tab = { id: 1, url: HTTPS_MATCH, documentId: 'document-1', browserDocumentId: 'browser-document-1' };
  const result = await fillInlineSelectedEntry(deps, tab, 'vault-1', 'entry-cred', 'exact', 'otp-1', 'automatic', 'totp');
  expect(result).toEqual({ status: 'filled' });
  expect(sendFill.mock.calls[0]![2]).toEqual([{ kind: 'totp', value: '94287082', expiresAt: 60000, username: 'ada@example.com' }]);
});

it('blocks TOTP delivery if the unlocked session changes during generation', async () => {
  const world = buildVaultWorld();
  const { deps, sendFill } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });
  let checks = 0;
  deps.captureFillSession = () => () => { if (++checks > 1) throw new Error('locked'); };
  const tab = { id: 1, url: HTTPS_MATCH, documentId: 'document-1', browserDocumentId: 'browser-document-1' };
  expect((await fillInlineSelectedEntry(deps, tab, 'vault-1', 'entry-cred', 'exact', 'otp-1', 'automatic', 'totp')).status).toBe('blocked');
  expect(sendFill).not.toHaveBeenCalled();
});

it('blocks OTP autofill when multiple custom TOTP sources have no canonical choice', async () => {
  const world = buildVaultWorld();
  const original = world.secrets.get('entry-cred')!;
  if (original.entryType !== 'credential') throw new Error('fixture');
  const params = { secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1' as const, digits: 6 as const, period: 30 };
  world.secrets.set('entry-cred', { ...original, content: { ...original.content, totp: null, customFields: [
    { id: 'custom:one', label: 'First', type: 'totp', value: params },
    { id: 'custom:two', label: 'Second', type: 'totp', value: params },
  ] } });
  const { deps, sendFill } = await makeHarness(world, { id: 1, url: HTTPS_MATCH });
  deps.captureFillSession = () => () => {};
  const tab = { id: 1, url: HTTPS_MATCH, documentId: 'document-1', browserDocumentId: 'browser-document-1' };
  expect((await fillInlineSelectedEntry(deps, tab, 'vault-1', 'entry-cred', 'exact', 'otp-1', 'automatic', 'totp')).status).toBe('blocked');
  expect(sendFill).not.toHaveBeenCalled();
});

it.each(['vault/fill', 'vault/login'] as const)('records successful native %s selection for the same tab, but not after invalidation', async type => {
  const { InMemoryInlineAutofillRecency } = await import('./inline-runtime');
  const recency = new InMemoryInlineAutofillRecency();
  recency.rememberForTab(7, HTTPS_MATCH, 'vault-1', 'old-entry');
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  Object.assign(h.deps, { inlineRecency: recency });
  const result = await dispatchVaultCommand(h.deps, { type, vaultId: 'vault-1', entryId: 'entry-cred' });
  expect(result).toEqual({ ok: true, fill: { status: 'filled' } });
  expect(recency.preferredForTab(7, HTTPS_MATCH)).toMatchObject({ vaultId: 'vault-1', entryId: 'entry-cred' });
  recency.rememberForTab(7, HTTPS_MATCH, 'vault-1', 'old-entry');
  h.sendFill.mockImplementationOnce(async () => { recency.clear(); return { ok: true }; });
  await dispatchVaultCommand(h.deps, { type, vaultId: 'vault-1', entryId: 'entry-cred' });
  expect(recency.preferredForTab(7, HTTPS_MATCH)).toBeNull();
});

it('does not restore a native selection after the bound tab navigates to a different same-host document', async () => {
  const { InMemoryInlineAutofillRecency } = await import('./inline-runtime');
  const recency = new InMemoryInlineAutofillRecency();
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  Object.assign(h.deps, { inlineRecency: recency });
  h.sendFill.mockImplementationOnce(async () => {
    h.deps.getActiveTab = async () => ({ id: 7, url: 'https://example.com/other', documentId: 'new-document', browserDocumentId: 'new-browser-document' });
    return { ok: true };
  });
  await dispatchVaultCommand(h.deps, { type: 'vault/fill', vaultId: 'vault-1', entryId: 'entry-cred' });
  expect(recency.preferredForTab(7, HTTPS_MATCH)).toBeNull();
});

it('keeps a successful native login selection after its same-host submit navigates to MFA', async () => {
  const { InMemoryInlineAutofillRecency } = await import('./inline-runtime');
  const recency = new InMemoryInlineAutofillRecency();
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  Object.assign(h.deps, { inlineRecency: recency });
  h.sendFill.mockImplementationOnce(async () => {
    h.deps.getActiveTab = async () => ({ id: 7, url: 'https://example.com/mfa', documentId: 'new-document', browserDocumentId: 'new-browser-document' });
    return { ok: true };
  });
  expect(await dispatchVaultCommand(h.deps, { type: 'vault/login', vaultId: 'vault-1', entryId: 'entry-cred' }))
    .toEqual({ ok: true, fill: { status: 'filled' } });
  expect(recency.preferredForTab(7, 'https://example.com/mfa')).toMatchObject({ entryId: 'entry-cred' });
});

it.each(['failed', 'foreign-navigation'] as const)('does not remember a native login after %s', async scenario => {
  const { InMemoryInlineAutofillRecency } = await import('./inline-runtime');
  const recency = new InMemoryInlineAutofillRecency();
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  Object.assign(h.deps, { inlineRecency: recency });
  h.sendFill.mockImplementationOnce(async () => {
    if (scenario === 'foreign-navigation') {
      recency.navigation(7, 'https://other.test/');
      h.deps.getActiveTab = async () => ({ id: 7, url: 'https://other.test/', documentId: 'new', browserDocumentId: 'new-browser' });
      return { ok: true };
    }
    return { ok: false, reason: 'no-form' };
  });
  await dispatchVaultCommand(h.deps, { type: 'vault/fill', vaultId: 'vault-1', entryId: 'entry-cred' });
  expect(recency.preferredForTab(7, HTTPS_MATCH)).toBeNull();
});

it('waits for native login verification before offering OTP account continuation', async () => {
  const { InMemoryInlineAutofillRecency, handleInlineAutofillContentMessage } = await import('./inline-runtime');
  const { INLINE_AUTOFILL_CHANNEL } = await import('@shared/messaging');
  const recency = new InMemoryInlineAutofillRecency();
  recency.rememberForTab(7, HTTPS_MATCH, 'vault-1', 'old-entry');
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  let release!: (tab: ActiveTab) => void, started!: () => void;
  const blocked = new Promise<ActiveTab>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  Object.assign(h.deps, { inlineRecency: recency, resolveTabDocument: async () => { started(); return blocked; } });
  const native = dispatchVaultCommand(h.deps, { type: 'vault/login', vaultId: 'vault-1', entryId: 'entry-cred' });
  await ready;
  const meta = [{ ...buildVaultWorld().metadata[0]!, username: 'ada@example.com' }, { ...buildVaultWorld().metadata[0]!, id: 'old-entry', username: 'old@example.com' }];
  let settled = false;
  const result = handleInlineAutofillContentMessage({ recency, getStatus: async () => 'unlocked', getMetadata: async () => meta,
    fill: async () => ({ status: 'filled' }) }, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId: 'a'.repeat(32), purpose: 'totp' },
    { id: 'ext', frameId: 0, documentId: 'mfa-browser', url: 'https://example.com/mfa', tab: { id: 7, url: 'https://example.com/mfa' } } as chrome.runtime.MessageSender, 'ext').then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 30));
  try { expect(settled).toBe(false); }
  finally { release({ id: 7, url: 'https://example.com/mfa', documentId: 'mfa-document', browserDocumentId: 'mfa-browser' }); }
  await native;
  expect(await result).toMatchObject({ continuation: { vaultId: 'vault-1', entryId: 'entry-cred' } });
});

it('fails the waiting OTP lookup closed when native login verification fails', async () => {
  const { InMemoryInlineAutofillRecency, handleInlineAutofillContentMessage } = await import('./inline-runtime');
  const { INLINE_AUTOFILL_CHANNEL } = await import('@shared/messaging');
  const recency = new InMemoryInlineAutofillRecency(); recency.rememberForTab(7, HTTPS_MATCH, 'vault-1', 'old-entry');
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  let release!: (value: ActiveTab | null) => void, started!: () => void;
  const blocked = new Promise<ActiveTab | null>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  Object.assign(h.deps, { inlineRecency: recency, resolveTabDocument: async () => { started(); return blocked; } });
  const native = dispatchVaultCommand(h.deps, { type: 'vault/login', vaultId: 'vault-1', entryId: 'entry-cred' }); await ready;
  const lookup = handleInlineAutofillContentMessage({ recency, getStatus: async () => 'unlocked', getMetadata: async () => [], fill: async () => ({ status: 'filled' }) },
    { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId: 'a'.repeat(32), purpose: 'totp' },
    { id: 'ext', frameId: 0, documentId: 'mfa-browser', url: 'https://example.com/mfa', tab: { id: 7, url: 'https://example.com/mfa' } } as chrome.runtime.MessageSender, 'ext');
  release(null); await native;
  expect(await lookup).toEqual({ ok: false, code: 'unavailable' });
});

it('cancels an automatic OTP already decrypting when a native selection starts', async () => {
  const { InMemoryInlineAutofillRecency } = await import('./inline-runtime');
  const recency = new InMemoryInlineAutofillRecency();
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  h.deps.captureFillSession = () => () => {};
  let release!: () => void, started!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  const originalReveal = h.deps.data.revealEntry;
  h.deps.data.revealEntry = async (...args) => { started(); await blocked; return originalReveal(...args); };
  const current = recency.capture(7, HTTPS_MATCH);
  const target = { id: 7, url: HTTPS_MATCH, documentId: 'document-1', browserDocumentId: 'browser-document-1' };
  const result = fillInlineSelectedEntry(h.deps, target, 'vault-1', 'entry-cred', 'exact', 'otp-1', 'automatic', 'totp', () => { if (!current()) throw new Error('superseded'); });
  await ready; const finish = recency.beginNative(7, HTTPS_MATCH); release();
  expect((await result).status).toBe('blocked'); expect(h.sendFill).not.toHaveBeenCalled(); finish(false);
});

it.each(['lock', 'close', 'foreign'] as const)('fails pending OTP lookup closed after %s invalidation', async invalidation => {
  const { InMemoryInlineAutofillRecency, handleInlineAutofillContentMessage } = await import('./inline-runtime');
  const { INLINE_AUTOFILL_CHANNEL } = await import('@shared/messaging');
  const recency = new InMemoryInlineAutofillRecency(); recency.rememberForTab(7, HTTPS_MATCH, 'vault-1', 'old-entry');
  const h = await makeHarness(buildVaultWorld(), { id: 7, url: HTTPS_MATCH });
  let release!: (value: ActiveTab) => void, started!: () => void;
  const blocked = new Promise<ActiveTab>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { started = resolve; });
  Object.assign(h.deps, { inlineRecency: recency, resolveTabDocument: async () => { started(); return blocked; } });
  const native = dispatchVaultCommand(h.deps, { type: 'vault/login', vaultId: 'vault-1', entryId: 'entry-cred' }); await ready;
  const lookup = handleInlineAutofillContentMessage({ recency, getStatus: async () => 'unlocked', getMetadata: async () => [], fill: async () => ({ status: 'filled' }) },
    { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId: 'a'.repeat(32), purpose: 'totp' },
    { id: 'ext', frameId: 0, documentId: 'mfa-browser', url: 'https://example.com/mfa', tab: { id: 7, url: 'https://example.com/mfa' } } as chrome.runtime.MessageSender, 'ext');
  await new Promise(resolve => setTimeout(resolve, 10));
  if (invalidation === 'lock') recency.clear(); else if (invalidation === 'close') recency.clearTab(7); else recency.navigation(7, 'https://other.test/');
  expect(await lookup).toEqual({ ok: false, code: 'unavailable' });
  release({ id: 7, url: 'https://example.com/mfa', documentId: 'new', browserDocumentId: 'new-browser' });
  await native; expect(recency.preferredForTab(7, HTTPS_MATCH)).toBeNull();
});
