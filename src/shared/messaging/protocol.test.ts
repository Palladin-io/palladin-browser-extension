import { describe, expect, it } from "vitest";

import {
  BRIDGE_CHANNEL,
  createEnvelope,
  isBridgeMessage,
  isBridgeMessageType,
  isWindowEnvelope,
} from "./protocol";

describe("isBridgeMessageType", () => {
  it("accepts known discriminants", () => {
    expect(isBridgeMessageType("bridge/hello")).toBe(true);
    expect(isBridgeMessageType("webauthn/request")).toBe(true);
  });

  it("rejects unknown or non-string values", () => {
    expect(isBridgeMessageType("bridge/unknown")).toBe(false);
    expect(isBridgeMessageType(42)).toBe(false);
    expect(isBridgeMessageType(null)).toBe(false);
  });
});

describe('share-save Port vocabulary', () => {
  it('accepts only fully validated page requests', () => {
    const requestId = '11111111-1111-4111-8111-111111111111';
    expect(isBridgeMessage({ type: 'share-save/request', request: {
      channel: 'palladin.entry-share.extension-save.v1', type: 'status', requestId,
    } })).toBe(true);
    expect(isBridgeMessage({ type: 'share-save/request', request: {
      channel: 'palladin.entry-share.extension-save.v1', type: 'status', requestId, extra: 'bad',
    } })).toBe(false);
    expect(isBridgeMessage({ type: 'share-save/response', response: {
      channel: 'palladin.entry-share.extension-save.v1', type: 'response', requestId, status: 'saved',
    } })).toBe(true);
    expect(isBridgeMessage({ type: 'share-save/abandon', requestId })).toBe(true);
    expect(isBridgeMessage({ type: 'share-save/abandon', requestId: 'not-a-uuid' })).toBe(false);
  });
});

describe("WebAuthn bridge vocabulary", () => {
  const requestId = "b".repeat(32);
  const get = { kind: "get", challenge: "AAAAAAAAAAAAAAAAAAAAAA", allowCredentials: [], conditional: false };
  const create = { kind: "create", rp: { id: "example.com", name: "Example" }, user: { id: "dXNlcg", name: "ada", displayName: "Ada" },
    challenge: "AAAAAAAAAAAAAAAAAAAAAA", algorithms: [-49, -7], excludeCredentials: [] };

  it("accepts strictly shaped requests and results", () => {
    expect(isBridgeMessage({ type: "webauthn/request", requestId, request: get })).toBe(true);
    expect(isBridgeMessage({ type: "webauthn/request", requestId, request: create })).toBe(true);
    expect(isBridgeMessage({ type: "webauthn/result", requestId, result: { status: "fallback" } })).toBe(true);
    expect(isBridgeMessage({ type: "webauthn/result", requestId, result: { status: "aborted" } })).toBe(true);
  });

  it.each([
    ["an origin chosen by the page", { ...get, origin: "https://evil.example" }],
    ["client data supplied by the page", { ...get, clientDataJSON: "e30" }],
    ["a non-base64url challenge", { ...get, challenge: "not base64!" }],
    ["an oversized user handle", { ...create, user: { ...create.user, id: "A".repeat(90) } }],
    ["too many credential IDs", { ...get, allowCredentials: Array(65).fill("AAAA") }],
  ])("rejects %s", (_name, request) => {
    expect(isBridgeMessage({ type: "webauthn/request", requestId, request })).toBe(false);
  });

  it("rejects a private key in a result", () => {
    expect(isBridgeMessage({ type: "webauthn/result", requestId, result: { status: "credential", credential: {
      kind: "get", id: "AAAA", clientDataJSON: "e30", authenticatorData: "AAAA", signature: "AAAA", userHandle: null, privateKey: "AAAA" } } })).toBe(false);
  });
});

describe("isBridgeMessage", () => {
  it("accepts each well-formed variant", () => {
    expect(isBridgeMessage({ type: "bridge/hello", nonce: "abc" })).toBe(true);
    expect(isBridgeMessage({ type: "bridge/ready" })).toBe(true);
    expect(isBridgeMessage({ type: "bridge/ping", at: 1 })).toBe(true);
    expect(isBridgeMessage({ type: "bridge/pong", at: 2 })).toBe(true);
    expect(isBridgeMessage({ type: "webauthn/cancel", requestId: "a".repeat(32) })).toBe(true);
    expect(isBridgeMessage({ type: "session/activity" })).toBe(false);
  });

  it("rejects malformed variants", () => {
    expect(isBridgeMessage({ type: "bridge/hello" })).toBe(false); // missing nonce
    expect(isBridgeMessage({ type: "bridge/hello", nonce: "" })).toBe(false); // empty nonce
    expect(isBridgeMessage({ type: "bridge/ping", at: "soon" })).toBe(false); // wrong type
    expect(isBridgeMessage({ type: "bridge/ping", at: Number.NaN })).toBe(false);
    expect(isBridgeMessage({ type: "webauthn/cancel", requestId: "not-hex" })).toBe(false);
  });

  it("rejects non-objects and unknown types", () => {
    expect(isBridgeMessage(null)).toBe(false);
    expect(isBridgeMessage("bridge/ready")).toBe(false);
    expect(isBridgeMessage({ type: "evil" })).toBe(false);
  });
});

describe("createEnvelope / isWindowEnvelope", () => {
  it("round-trips a valid envelope", () => {
    const envelope = createEnvelope("isolated->main", "nonce-1", {
      type: "bridge/ready",
    });
    expect(envelope.channel).toBe(BRIDGE_CHANNEL);
    expect(isWindowEnvelope(envelope)).toBe(true);
  });

  it("rejects envelopes with the wrong channel, direction, nonce, or payload", () => {
    const base = createEnvelope("main->isolated", "n", { type: "bridge/ready" });
    expect(isWindowEnvelope({ ...base, channel: "other" })).toBe(false);
    expect(isWindowEnvelope({ ...base, direction: "sideways" })).toBe(false);
    expect(isWindowEnvelope({ ...base, nonce: "" })).toBe(false);
    expect(isWindowEnvelope({ ...base, payload: { type: "evil" } })).toBe(false);
  });
});
