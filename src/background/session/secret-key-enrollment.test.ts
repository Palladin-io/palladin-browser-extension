import { toBase64Url } from "@palladin/crypto";
import { describe, expect, it, vi } from "vitest";

import { AuthClient, type FetchLike } from "./auth-client";
import { SecretKeyEnrollment } from "./secret-key-enrollment";

const openPairingEnvelope = vi.hoisted(() => vi.fn<() => Promise<Uint8Array>>());
vi.mock("@palladin/crypto", async (importOriginal) => ({
  ...await importOriginal<typeof import("@palladin/crypto")>(),
  openPairingEnvelope,
}));

const API = "https://api.test";
const ACCOUNT_ID = "11223344-5566-4778-8990-aabbccddeeff";
const TRANSFER_ID = "07070707-0707-4707-8707-070707070707";

describe("Secret Key transfer cancelled during decryption", () => {
  it("wipes the opened secret instead of keeping it after sign-out", async () => {
    const doFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url === `${API}/api/auth/secret-key-transfers`) {
        return Response.json({ transferId: TRANSFER_ID, challenge: toBase64Url(new Uint8Array(32).fill(9)),
          pollToken: "poll-token", expiresAt: new Date(1_000_000 + 300_000).toISOString() });
      }
      if (url.endsWith("/claim")) {
        return Response.json({ kemCiphertext: toBase64Url(new Uint8Array(1120)), ciphertext: "opaque" });
      }
      return new Response(null, { status: 204 });
    };
    const scope = { accountId: ACCOUNT_ID, apiUrl: API };
    const enrollment = new SecretKeyEnrollment(new AuthClient(doFetch, API), () => 1_000_000);
    enrollment.require(scope);
    await enrollment.startTransfer();
    const secret = new Uint8Array(16).fill(7);
    let finishOpening!: (value: Uint8Array) => void;
    openPairingEnvelope.mockReturnValueOnce(new Promise((resolve) => { finishOpening = resolve; }));

    const poll = enrollment.pollTransfer();
    await vi.waitFor(() => expect(openPairingEnvelope).toHaveBeenCalledOnce());
    enrollment.cancel();
    finishOpening(secret);

    await expect(poll).rejects.toMatchObject({ code: "secret-key-transfer-failed" });
    expect(secret.every((byte) => byte === 0)).toBe(true);
    enrollment.require(scope);
    expect(enrollment.pendingSecret(scope)).toBeNull();
  });
});
