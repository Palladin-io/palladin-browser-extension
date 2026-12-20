import { describe, expect, it, vi } from "vitest";

import { INLINE_AUTOFILL_CHANNEL } from "@shared/messaging";
import type { FillResult } from "./commands";
import type { EntryMetadata } from "./entry-metadata";
import { ENTRY_USAGE_KEY, EntryUsage } from "./entry-usage";
import {
  appleInlineFrameStillAuthorized,
  handleInlineAutofillContentMessage,
  InMemoryInlineAutofillRecency,
  type InlineAutofillDeps,
} from "./inline-runtime";

const documentId = "a".repeat(32);
const browserDocumentId = "browser-document";
const sender = {
  id: "extension-id",
  frameId: 0,
  url: "https://accounts.example.com/login",
  documentId: browserDocumentId,
  tab: { id: 7, url: "https://accounts.example.com/login" },
} as chrome.runtime.MessageSender;
const entries: EntryMetadata[] = [{
  id: "entry-1",
  vaultId: "vault-1",
  vaultName: "Personal",
  name: "Example login",
  type: 1,
  username: "ada@example.com",
  urlDomain: "accounts.example.com",
  updatedAt: "2026-08-16T00:00:00Z",
}];

function deps(overrides: Partial<InlineAutofillDeps> = {}): InlineAutofillDeps {
  return {
    getStatus: vi.fn(async () => "unlocked" as const),
    getMetadata: vi.fn(async () => entries),
    fill: vi.fn(async (): Promise<FillResult> => ({ status: "filled" })),
    ...overrides,
  };
}

describe("inline autofill content runtime", () => {
  it("returns only exact-host credential metadata while unlocked", async () => {
    expect(await handleInlineAutofillContentMessage(deps(), {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/list",
      documentId,
    }, sender, "extension-id")).toEqual({
      ok: true,
      kind: "suggestions",
      status: "ready",
      entries: [{
        vaultId: "vault-1",
        entryId: "entry-1",
        name: "Example login",
        username: "ada@example.com",
        vaultName: "Personal",
        urlDomain: "accounts.example.com",
        updatedAt: "2026-08-16T00:00:00Z",
        match: "exact",
      }],
    });
  });

  it("returns no metadata while locked", async () => {
    const getMetadata = vi.fn(async () => entries);
    expect(await handleInlineAutofillContentMessage(deps({
      getStatus: async () => "locked",
      getMetadata,
    }), { channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId }, sender, "extension-id"))
      .toEqual({ ok: true, kind: "suggestions", status: "locked", entries: [] });
    expect(getMetadata).not.toHaveBeenCalled();
  });

  it("binds fill to the browser-authenticated sender document", async () => {
    const fill = vi.fn(async () => ({ status: "filled" }) as const);
    expect(await handleInlineAutofillContentMessage(deps({ fill }), {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/fill", intent: "manual",
      documentId,
      vaultId: "vault-1",
      entryId: "entry-1",
      scope: "exact",
      loginTargetId: "login-1",
    }, sender, "extension-id")).toEqual({ ok: true, kind: "fill", status: "filled" });
    expect(fill).toHaveBeenCalledWith({
      id: 7,
      url: "https://accounts.example.com/login",
      documentId,
      browserDocumentId,
    }, "vault-1", "entry-1", "exact", "login-1", "manual");
  });

  it("reports a network failure as temporary unavailability, not a security block", async () => {
    expect(await handleInlineAutofillContentMessage(deps({
      fill: async (): Promise<FillResult> => ({ status: "blocked", reason: "network" }),
    }), {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/fill", intent: "manual",
      documentId,
      vaultId: "vault-1",
      entryId: "entry-1",
      scope: "exact",
      loginTargetId: "login-1",
    }, sender, "extension-id")).toEqual({
      ok: true,
      kind: "fill",
      status: "unavailable",
    });
  });

  it("returns same-registrable-domain entries as explicit related choices", async () => {
    const sibling: EntryMetadata = {
      ...entries[0]!,
      id: "entry-related",
      urlDomain: "login.example.com",
    };
    const result = await handleInlineAutofillContentMessage(deps({
      getMetadata: async () => [...entries, sibling],
    }), {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/list",
      documentId,
    }, sender, "extension-id");
    expect(result).toMatchObject({
      ok: true,
      kind: "suggestions",
      entries: [
        { entryId: "entry-1", match: "exact" },
        { entryId: "entry-related", match: "related" },
      ],
    });
  });

  it("keeps the last used login first after a lock and a worker restart", async () => {
    const stored: Record<string, unknown> = {};
    const storage = { get: async () => stored, set: async (values: Record<string, unknown>) => { Object.assign(stored, values); } };
    const second: EntryMetadata = { ...entries[0]!, id: "entry-2", name: "Second login", username: "grace@example.com" };
    const session = { profileId: "api:user", memberKeyVersion: 1,
      seal: (plaintext: Uint8Array) => btoa(new TextDecoder().decode(plaintext)),
      open: (payload: string) => new TextEncoder().encode(atob(payload)),
      pull: async () => { throw new Error("offline"); }, push: async () => false };
    const beforeLock = new EntryUsage(storage);
    beforeLock.open(session);
    const first = new InMemoryInlineAutofillRecency(beforeLock);
    const getMetadata = async () => [entries[0]!, second];
    await handleInlineAutofillContentMessage(deps({ recency: first, getMetadata }), {
      channel: INLINE_AUTOFILL_CHANNEL, type: "inline/fill", intent: "manual", documentId,
      vaultId: "vault-1", entryId: "entry-2", scope: "exact", loginTargetId: "login-2",
    }, sender, "extension-id");
    await vi.waitFor(() => expect(stored).toHaveProperty([ENTRY_USAGE_KEY]));
    first.clear();

    const afterRestart = new EntryUsage(storage);
    afterRestart.open(session);
    expect(await handleInlineAutofillContentMessage(deps({ recency: new InMemoryInlineAutofillRecency(afterRestart), getMetadata }),
      { channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId }, sender, "extension-id"))
      .toMatchObject({ entries: [{ entryId: "entry-2" }, { entryId: "entry-1" }] });
  });

  it("drops an unpersisted preference when the session locks", async () => {
    const recency = new InMemoryInlineAutofillRecency();
    const second: EntryMetadata = {
      ...entries[0]!,
      id: "entry-2",
      name: "Second login",
      username: "grace@example.com",
    };
    const subject = deps({
      recency,
      getMetadata: async () => [entries[0]!, second],
    });

    await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/fill", intent: "manual",
      documentId,
      vaultId: "vault-1",
      entryId: "entry-2",
      scope: "exact",
      loginTargetId: "login-2",
    }, sender, "extension-id");

    const preferred = await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/list",
      documentId,
    }, sender, "extension-id");
    expect(preferred).toMatchObject({
      entries: [
        { entryId: "entry-2", username: "grace@example.com" },
        { entryId: "entry-1", username: "ada@example.com" },
      ],
    });

    recency.clear();
    const cleared = await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/list",
      documentId,
    }, sender, "extension-id");
    expect(cleared).toMatchObject({ entries: [{ entryId: "entry-1" }, { entryId: "entry-2" }] });
  });

  it("ranks an explicitly chosen provider account above recency and reports Palladin fills", async () => {
    const recency = new InMemoryInlineAutofillRecency();
    recency.remember("vault-1", "entry-1");
    const second: EntryMetadata = { ...entries[0]!, id: "entry-2", name: "Work", username: "grace@example.com" };
    const filled = vi.fn();
    const preferred = vi.fn((_tab: number, _url: string, candidates: readonly EntryMetadata[]) =>
      candidates.find((entry) => entry.id === "entry-2") ?? null);
    const subject = deps({ recency, getMetadata: async () => [entries[0]!, second], signIn: { preferred, filled } });
    const listed = await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId,
    }, sender, "extension-id");
    expect(listed).toMatchObject({ entries: [{ entryId: "entry-2" }, { entryId: "entry-1" }] });
    expect(preferred).toHaveBeenCalledWith(7, sender.url, expect.any(Array));

    await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL, type: "inline/fill", intent: "automatic", documentId,
      vaultId: "vault-1", entryId: "entry-2", scope: "exact", loginTargetId: "login-2",
    }, sender, "extension-id");
    expect(filled).toHaveBeenCalledWith(7, sender.url, second, "automatic");

    preferred.mockReturnValue(null);
    const fallback = await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId,
    }, sender, "extension-id");
    expect(fallback).toMatchObject({ entries: [{ entryId: "entry-2" }, { entryId: "entry-1" }] });
  });

  it("allows Apple's same-origin child frame and rejects unrelated frames", async () => {
    const subject = deps();
    const appleSender = {
      ...sender,
      frameId: 1,
      url: 'https://idmsa.apple.com/appleauth/auth/signin',
      tab: { id: 7, url: 'https://idmsa.apple.com/IDMSWebAuth/signin' },
    } as chrome.runtime.MessageSender;
    expect(await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/list",
      documentId,
    }, appleSender, 'extension-id'))
      .toMatchObject({ ok: true, kind: 'suggestions', status: 'ready' });
    const fill = vi.fn(async () => ({ status: 'filled' }) as const);
    expect(await handleInlineAutofillContentMessage(deps({ fill }), {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: 'inline/fill', intent: 'manual', documentId,
      vaultId: 'vault-1', entryId: 'entry-1', scope: 'exact', loginTargetId: 'login-1',
    }, appleSender, 'extension-id')).toMatchObject({ ok: true, kind: 'fill', status: 'filled' });
    expect(fill).toHaveBeenCalledWith({
      id: 7, url: appleSender.url, documentId, browserDocumentId,
    }, 'vault-1', 'entry-1', 'exact', 'login-1', 'manual');
    const accountAppleSender = {
      ...appleSender,
      url: 'https://idmsa.apple.com/appleauth/auth/authorize/signin',
      tab: { id: 7, url: 'https://account.apple.com/sign-in' },
    } as chrome.runtime.MessageSender;
    expect(await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId,
    }, accountAppleSender, 'extension-id'))
      .toMatchObject({ ok: true, kind: 'suggestions', status: 'ready' });
    fill.mockClear();
    expect(await handleInlineAutofillContentMessage(deps({ fill }), {
      channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'manual', documentId,
      vaultId: 'vault-1', entryId: 'entry-1', scope: 'exact', loginTargetId: 'login-1',
    }, accountAppleSender, 'extension-id'))
      .toMatchObject({ ok: true, kind: 'fill', status: 'filled' });
    expect(fill).toHaveBeenCalledWith({
      id: 7, url: accountAppleSender.url, documentId, browserDocumentId,
    }, 'vault-1', 'entry-1', 'exact', 'login-1', 'manual');
    expect(await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId,
    }, { ...accountAppleSender, tab: { id: 7, url: 'https://other.example.com/sign-in' } as chrome.tabs.Tab }, 'extension-id'))
      .toEqual({ ok: false, code: 'unavailable' });
    vi.mocked(subject.getStatus).mockClear();
    expect(await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/list",
      documentId,
    }, { ...sender, frameId: 1 }, "extension-id")).toEqual({ ok: false, code: "unavailable" });
    expect(await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/list",
      documentId,
    }, { ...appleSender, url: 'https://other.example.com/login' }, 'extension-id'))
      .toEqual({ ok: false, code: 'unavailable' });
    expect(subject.getStatus).not.toHaveBeenCalled();
  });

  it('rechecks the live Apple top URL after the initial sender check', async () => {
    const frameUrl = 'https://idmsa.apple.com/appleauth/auth/authorize/signin';
    let topUrl = 'https://account.apple.com/sign-in';
    const readCurrentTopUrl = vi.fn(async () => topUrl);
    expect(await appleInlineFrameStillAuthorized(frameUrl, 7, readCurrentTopUrl)).toBe(true);
    topUrl = 'https://account.apple.com/account';
    expect(await appleInlineFrameStillAuthorized(frameUrl, 7, readCurrentTopUrl)).toBe(false);
    topUrl = 'https://other.example.com/sign-in';
    expect(await appleInlineFrameStillAuthorized(frameUrl, 7, readCurrentTopUrl)).toBe(false);
    expect(readCurrentTopUrl).toHaveBeenCalledTimes(3);
    expect(readCurrentTopUrl).toHaveBeenCalledWith(7);
  });

  it("leaves the user-gesture surface command to the synchronous background adapter", async () => {
    const subject = deps();
    expect(await handleInlineAutofillContentMessage(subject, {
      channel: INLINE_AUTOFILL_CHANNEL,
      type: "inline/open-palladin",
      documentId,
    }, sender, "extension-id")).toBeNull();
    expect(subject.getStatus).not.toHaveBeenCalled();
  });
});


it('rejects an automatic related-host fill before delivery', async () => {
  const fill = vi.fn();
  expect(await handleInlineAutofillContentMessage(deps({ fill }), {
    channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'automatic', documentId,
    vaultId: 'vault-1', entryId: 'entry-1', scope: 'related', loginTargetId: 'login-1',
  }, sender, 'extension-id')).toEqual({ ok: true, kind: 'fill', status: 'blocked' });
  expect(fill).not.toHaveBeenCalled();
});

 it("includes the stored catalog icon in suggestions", async () => {
   const result = await handleInlineAutofillContentMessage(deps({
     getMetadata: async () => [{ ...entries[0]!, icon: "catalog-reference" }],
     loadIcon: async () => "data:image/png;base64,iVBORw0KGgo=",
   }), { channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId }, sender, "extension-id");
   expect(result).toMatchObject({ entries: [{ iconDataUrl: "data:image/png;base64,iVBORw0KGgo=" }] });
 });

it("discards suggestions if the session locks while an icon loads", async () => {
  let status: "unlocked" | "locked" = "unlocked";
  const result = await handleInlineAutofillContentMessage(deps({
    getStatus: async () => status,
    getMetadata: async () => [{ ...entries[0]!, icon: "catalog-reference" }],
    loadIcon: async () => { status = "locked"; return undefined; },
  }), { channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId }, sender, "extension-id");
  expect(result).toEqual({ ok: true, kind: "suggestions", status: "locked", entries: [] });
});

it('keeps the selected exact-host account independent in each tab across navigation', async () => {
  const recency = new InMemoryInlineAutofillRecency();
  const second = { ...entries[0]!, id: 'entry-2', name: 'Second', username: 'grace@example.com' };
  const subject = deps({ recency, getMetadata: async () => [entries[0]!, second] });
  const fill = (entryId: string) => ({ channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'manual', documentId,
    vaultId: 'vault-1', entryId, scope: 'exact', loginTargetId: 'login-1' });
  const tab2 = { ...sender, tab: { id: 8, url: sender.url } } as chrome.runtime.MessageSender;
  await handleInlineAutofillContentMessage(subject, fill('entry-1'), sender, 'extension-id');
  await handleInlineAutofillContentMessage(subject, fill('entry-2'), tab2, 'extension-id');
  const next = { ...sender, url: 'https://accounts.example.com/mfa', tab: { id: 7, url: 'https://accounts.example.com/mfa' } } as chrome.runtime.MessageSender;
  const result = await handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId, purpose: 'totp' }, next, 'extension-id');
  expect(result).toMatchObject({ entries: [{ entryId: 'entry-1' }, { entryId: 'entry-2' }] });
});


it('routes a TOTP request only from the authenticated top-frame document', async () => {
  const fill = vi.fn<InlineAutofillDeps['fill']>(async () => ({ status: 'filled' }) as const);
  const cmd = { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'automatic', documentId,
    vaultId: 'vault-1', entryId: 'entry-1', scope: 'exact', loginTargetId: 'otp-1', purpose: 'totp' };
  expect(await handleInlineAutofillContentMessage(deps({ fill }), cmd, sender, 'extension-id'))
    .toEqual({ ok: true, kind: 'fill', status: 'filled' });
  expect(fill.mock.calls[0]![6]).toBe('totp');
  const child = { ...sender, frameId: 1 } as chrome.runtime.MessageSender;
  expect(await handleInlineAutofillContentMessage(deps({ fill }), cmd, child, 'extension-id')).toEqual({ ok: false, code: 'unavailable' });
});

it('retains a missing tab account as an explicit continuation instead of silently switching accounts', async () => {
  const recency = new InMemoryInlineAutofillRecency();
  recency.rememberForTab(7, sender.url!, 'vault-1', 'removed');
  const result = await handleInlineAutofillContentMessage(deps({ recency }), {
    channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId, purpose: 'totp',
  }, sender, 'extension-id');
  expect(result).toMatchObject({ continuation: { vaultId: 'vault-1', entryId: 'removed' }, entries: [{ entryId: 'entry-1' }] });
});

it('does not restore account continuity when an earlier fill completes after lock or foreign navigation', async () => {
  for (const invalidation of ['lock', 'navigation', 'close'] as const) {
    const recency = new InMemoryInlineAutofillRecency();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const subject = deps({ recency, fill: async () => { await wait; return { status: 'filled' }; } });
    const request = handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'manual',
      documentId, vaultId: 'vault-1', entryId: 'entry-1', scope: 'exact', loginTargetId: 'login-1' }, sender, 'extension-id');
    await Promise.resolve(); await Promise.resolve();
    if (invalidation === 'lock') recency.clear();
    else if (invalidation === 'navigation') recency.navigation(7, 'https://foreign.example.test/');
    else recency.clearTab(7);
    release(); await request;
    expect(recency.preferredForTab(7, sender.url!)).toBeNull();
    expect(recency.rank("vault-1", "entry-1")).toBe(-1);
  }
});

it('preserves each tab account through ordinary password and OTP lists', async () => {
  const recency = new InMemoryInlineAutofillRecency();
  const second = { ...entries[0]!, id: 'entry-2', name: 'Second', username: 'grace@example.com' };
  const subject = deps({ recency, getMetadata: async () => [entries[0]!, second] });
  const cmd = (entryId: string) => ({ channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'manual', documentId, vaultId: 'vault-1', entryId, scope: 'exact', loginTargetId: 'login-1' });
  const tab2 = { ...sender, tab: { id: 8, url: sender.url } } as chrome.runtime.MessageSender;
  await handleInlineAutofillContentMessage(subject, cmd('entry-1'), sender, 'extension-id');
  await handleInlineAutofillContentMessage(subject, cmd('entry-2'), tab2, 'extension-id');
  const list = await handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId }, sender, 'extension-id');
  expect(list).toMatchObject({ continuation: { vaultId: 'vault-1', entryId: 'entry-1' }, entries: [{ entryId: 'entry-1' }, { entryId: 'entry-2' }] });
});

it('does not return a stale account when a native selection completes during a list lookup', async () => {
  const recency = new InMemoryInlineAutofillRecency(); recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-1');
  const second = { ...entries[0]!, id: 'entry-2', name: 'Second', username: 'grace@example.com' };
  let release!: () => void, started!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { started = resolve; });
  const subject = deps({ recency, getMetadata: async () => [{ ...entries[0]!, icon: 'example-icon' }, second],
    loadIcon: async () => { started(); await wait; return undefined; } });
  const request = handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId, purpose: 'totp' }, sender, 'extension-id');
  await ready;
  const finish = recency.beginNative(7, sender.url!);
  recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-2'); finish(true); release();
  const result = await request;
  expect(result).not.toMatchObject({ continuation: { entryId: 'entry-1' } });
});

it('blocks an old automatic OTP command after a newer native choice has completed', async () => {
  const recency = new InMemoryInlineAutofillRecency(); recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-1');
  const finish = recency.beginNative(7, sender.url!); recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-2'); finish(true);
  let writes = 0;
  const result = await handleInlineAutofillContentMessage(deps({ recency, fill: async () => { writes++; return { status: 'filled' }; } }),
    { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'automatic', documentId, vaultId: 'vault-1', entryId: 'entry-1', scope: 'exact', loginTargetId: 'otp-1', purpose: 'totp' }, sender, 'extension-id');
  expect(result).toEqual({ ok: true, kind: 'fill', status: 'blocked' }); expect(writes).toBe(0);
});

it('keeps a native selection authoritative after automatic continuation of that same account', async () => {
  const recency = new InMemoryInlineAutofillRecency();
  const second = { ...entries[0]!, id: 'entry-2', name: 'Second', username: 'grace@example.com' };
  const finish = recency.beginNative(7, sender.url!); recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-2'); finish(true);
  const subject = deps({ recency, getMetadata: async () => [entries[0]!, second], signIn: { preferred: () => entries[0]!, filled: () => {} } });
  await handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'automatic', documentId, vaultId: 'vault-1', entryId: 'entry-2', scope: 'exact', loginTargetId: 'otp-1', purpose: 'totp' }, sender, 'extension-id');
  const next = await handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId, purpose: 'totp' }, sender, 'extension-id');
  expect(next).toMatchObject({ continuation: { entryId: 'entry-2' } });
});

it('does not dispatch an old automatic fill when native selection begins during session lookup', async () => {
  const recency = new InMemoryInlineAutofillRecency(); recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-1');
  let release!: () => void, started!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { started = resolve; });
  let writes = 0;
  const subject = deps({ recency, getStatus: async () => { started(); await blocked; return 'unlocked'; }, fill: async () => { writes++; return { status: 'filled' }; } });
  const request = handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'automatic', documentId, vaultId: 'vault-1', entryId: 'entry-1', scope: 'exact', loginTargetId: 'otp-1', purpose: 'totp' }, sender, 'extension-id');
  await ready; const finish = recency.beginNative(7, sender.url!); release();
  await new Promise(resolve => setTimeout(resolve, 20)); expect(writes).toBe(0);
  recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-2'); finish(true);
  expect(await request).toEqual({ ok: true, kind: 'fill', status: 'blocked' }); expect(writes).toBe(0);
});

it('fails an earlier list closed when native selection fails during session lookup', async () => {
  const recency = new InMemoryInlineAutofillRecency(); recency.rememberForTab(7, sender.url!, 'vault-1', 'entry-1');
  let release!: () => void, started!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { started = resolve; });
  const subject = deps({ recency, getStatus: async () => { started(); await blocked; return 'unlocked'; } });
  const request = handleInlineAutofillContentMessage(subject, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId, purpose: 'totp' }, sender, 'extension-id');
  await ready; const finish = recency.beginNative(7, sender.url!); finish(false); release();
  expect(await request).toEqual({ ok: false, code: 'unavailable' });
});

describe('related-host account continuation across login stages', () => {
  const related: EntryMetadata = { ...entries[0]!, id: 'entry-related', urlDomain: 'login.example.com' };
  const command = (intent: 'manual' | 'automatic', entryId = 'entry-related', purpose?: 'totp') => ({
    channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent, documentId, vaultId: 'vault-1', entryId,
    scope: 'related', loginTargetId: 'login-1', ...(purpose ? { purpose } : {}),
  });
  const at = (url: string, tabId = 7) => ({ ...sender, url, tab: { id: tabId, url } }) as chrome.runtime.MessageSender;

  function subject() {
    const recency = new InMemoryInlineAutofillRecency();
    const fill = vi.fn<InlineAutofillDeps['fill']>(async () => ({ status: 'filled' }) as const);
    return { recency, fill, deps: deps({ recency, fill, getMetadata: async () => [related] }) };
  }

  it('fills later password and TOTP stages with the account explicitly chosen in this tab', async () => {
    const { deps: d, fill } = subject();
    await handleInlineAutofillContentMessage(d, command('manual'), at('https://accounts.example.com/identifier'), 'extension-id');
    const password = at('https://accounts.example.com/password');
    expect(await handleInlineAutofillContentMessage(d, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId }, password, 'extension-id'))
      .toMatchObject({ continuation: { vaultId: 'vault-1', entryId: 'entry-related' }, entries: [{ entryId: 'entry-related', match: 'related' }] });
    expect(await handleInlineAutofillContentMessage(d, command('automatic'), password, 'extension-id'))
      .toEqual({ ok: true, kind: 'fill', status: 'filled' });
    expect(await handleInlineAutofillContentMessage(d, command('automatic', 'entry-related', 'totp'), at('https://accounts.example.com/mfa'), 'extension-id'))
      .toEqual({ ok: true, kind: 'fill', status: 'filled' });
    expect(fill.mock.calls.slice(1).map(call => [call[3], call[5], call[6]]))
      .toEqual([['tab-continuation', 'automatic', undefined], ['tab-continuation', 'automatic', 'totp']]);
  });

  it('never fills a related host automatically without an explicit choice in the same tab and host', async () => {
    const { deps: d, fill } = subject();
    const blocked = { ok: true, kind: 'fill', status: 'blocked' };
    expect(await handleInlineAutofillContentMessage(d, command('automatic'), at('https://accounts.example.com/password'), 'extension-id')).toEqual(blocked);
    await handleInlineAutofillContentMessage(d, command('manual'), at('https://accounts.example.com/identifier'), 'extension-id');
    fill.mockClear();
    expect(await handleInlineAutofillContentMessage(d, command('automatic'), at('https://accounts.example.com/password', 8), 'extension-id')).toEqual(blocked);
    expect(await handleInlineAutofillContentMessage(d, command('automatic'), at('https://other.example.com/password'), 'extension-id')).toEqual(blocked);
    expect(await handleInlineAutofillContentMessage(d, command('automatic'), at('https://accounts.example.com/password'), 'extension-id')).toEqual(blocked);
    expect(fill).not.toHaveBeenCalled();
  });

  it('does not let another account ride on the tab continuation and forgets it on lock', async () => {
    const { deps: d, fill, recency } = subject();
    await handleInlineAutofillContentMessage(d, command('manual'), at('https://accounts.example.com/identifier'), 'extension-id');
    fill.mockClear();
    const blocked = { ok: true, kind: 'fill', status: 'blocked' };
    expect(await handleInlineAutofillContentMessage(d, command('automatic', 'entry-other'), at('https://accounts.example.com/password'), 'extension-id')).toEqual(blocked);
    recency.clear();
    expect(await handleInlineAutofillContentMessage(d, command('automatic'), at('https://accounts.example.com/password'), 'extension-id')).toEqual(blocked);
    expect(fill).not.toHaveBeenCalled();
  });

  it('lists the last used related login first without allowing it to fill another tab', async () => {
    const { deps: d, recency } = subject();
    await handleInlineAutofillContentMessage(d, command('manual'), at('https://accounts.example.com/identifier'), 'extension-id');
    const otherTab = { ...at('https://accounts.example.com/identifier'), tab: { id: 99, url: 'https://accounts.example.com/identifier' } } as chrome.runtime.MessageSender;
    const metadata = await d.getMetadata();
    const used = metadata.find((entry) => recency.rank(entry.vaultId, entry.id) >= 0)!;
    const unused = { ...used, id: 'entry-unused', name: 'AAA' };
    const listing = { ...d, getMetadata: async () => [unused, used] };
    const listed = await handleInlineAutofillContentMessage(listing, { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId }, otherTab, 'extension-id');
    expect(listed).toMatchObject({ entries: [{ entryId: used.id, match: 'related' }, { entryId: 'entry-unused', match: 'related' }] });
    expect(listed).not.toHaveProperty('continuation');
    expect(await handleInlineAutofillContentMessage(listing, command('automatic'), otherTab, 'extension-id')).toEqual({ ok: true, kind: 'fill', status: 'blocked' });
  });
});
