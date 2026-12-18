import { describe, expect, it } from "vitest";

import {
  INLINE_AUTOFILL_CHANNEL,
  isInlineAutofillCommand,
  isInlineAutofillResult,
} from "./inline-autofill";

const documentId = "a".repeat(32);

describe("inline autofill messages", () => {
  it("accepts exact list, fill, and open commands only", () => {
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId })).toBe(true);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/fill", intent: "manual", documentId, vaultId: "v", entryId: "e", scope: "exact", loginTargetId: "login-1" })).toBe(true);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/open-palladin", documentId })).toBe(true);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/submit-unavailable", documentId })).toBe(true);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/submit-unavailable", documentId, host: "example.com" })).toBe(false);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/submit-unavailable", documentId: "bad" })).toBe(false);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/list", documentId, extra: true })).toBe(false);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/fill", intent: "manual", documentId: "bad", vaultId: "v", entryId: "e", scope: "exact", loginTargetId: "login-1" })).toBe(false);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/fill", intent: "manual", documentId, vaultId: "v", entryId: "e", scope: "site-wide", loginTargetId: "login-1" })).toBe(false);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/fill", intent: "manual", documentId, vaultId: "v", entryId: "e", scope: "exact" })).toBe(false);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/passkey", documentId, vaultId: "v", entryId: "e" })).toBe(true);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/passkey", documentId, vaultId: "v", entryId: "e", rpId: "evil.com" })).toBe(false);
    expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/passkey", documentId, vaultId: "", entryId: "e" })).toBe(false);
  });

  it("accepts value-free strict responses", () => {
    expect(isInlineAutofillResult({
      ok: true,
      kind: "suggestions",
      status: "ready",
      entries: [{ vaultId: "v", entryId: "e", name: "Example", username: "ada@example.com", vaultName: "Personal", urlDomain: "example.com", updatedAt: "2026-08-29T08:00:00Z", match: "exact" }],
    })).toBe(true);
    expect(isInlineAutofillResult({ ok: true, kind: "fill", status: "filled" })).toBe(true);
    expect(isInlineAutofillResult({ ok: true, kind: "fill", status: "unavailable" })).toBe(true);
    expect(isInlineAutofillResult({ ok: true, kind: "surface", status: "opened" })).toBe(true);
    expect(isInlineAutofillResult({ ok: true, kind: "fill", status: "filled", value: "secret" })).toBe(false);
  });
});


it('requires explicit intent and leaves automatic related-host authorization to the worker', () => {
  const fill = { channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', documentId: 'a'.repeat(32),
    vaultId: 'v', entryId: 'e', scope: 'exact', loginTargetId: 'login-1' };
  expect(isInlineAutofillCommand(fill)).toBe(false);
  expect(isInlineAutofillCommand({ ...fill, intent: 'manual' })).toBe(true);
  expect(isInlineAutofillCommand({ ...fill, intent: 'automatic' })).toBe(true);
  expect(isInlineAutofillCommand({ ...fill, intent: 'automatic', scope: 'related' })).toBe(true);
  expect(isInlineAutofillCommand({ ...fill, intent: 'automatic', scope: 'tab-continuation' })).toBe(false);
  expect(isInlineAutofillCommand({ ...fill, intent: 'unknown' })).toBe(false);
});

it('does not accept a caller-supplied automatic session marker', () => {
  expect(isInlineAutofillCommand({ channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', intent: 'automatic', documentId,
    vaultId: 'v', entryId: 'e', scope: 'exact', loginTargetId: 'login-1', automaticFillSessionId: 'a'.repeat(32) })).toBe(false);
});

it.each([
  ["data:image/png;base64,iVBORw==", true],
  ["https://tracker.example/icon.png", false],
  ["data:image/svg+xml;base64,PHN2Zy8+", false],
  ["data:image/png;base64," + "A".repeat(1400000), false],
])("validates inline icon transport case %#", (iconDataUrl, accepted) => {
  expect(isInlineAutofillResult({ ok: true, kind: "suggestions", status: "ready", entries: [{
    vaultId: "v", entryId: "e", name: "Example", username: "synthetic", vaultName: "Personal",
    urlDomain: "example.com", updatedAt: "2026-10-17T00:00:00Z", match: "exact", iconDataUrl,
  }] })).toBe(accepted);
});
