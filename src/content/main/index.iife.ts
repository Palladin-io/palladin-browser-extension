/**
 * Main-world content script. This runs in the PAGE's JavaScript context — it
 * shares globals with the site, so it is treated as untrusted. It hosts the
 * WebAuthn interceptor and carries its messages to the isolated world through
 * the validated window bridge.
 *
 * It cannot reach `chrome.*` APIs and never touches secrets. The isolated world
 * re-validates everything this script sends (origin + source + nonce + type),
 * and the service worker gates every security-sensitive action, so a hostile
 * page script sharing this context cannot escalate through here.
 */

import {
  createEnvelope,
  generateNonce,
  validateInboundEnvelope,
} from "@shared/messaging";
import { installWebAuthnInterceptor } from "./webauthn";

const selfOrigin = window.location.origin;

// Pinned once the isolated world completes the handshake; until then we accept
// the bootstrap `bridge/hello` with no prior nonce (origin + source still gate).
let sessionNonce: string | null = null;
let bridgeReady!: (ready: boolean) => void;
// A page may call WebAuthn before the isolated world has loaded; wait for its handshake briefly.
const bridgeReadiness = new Promise<boolean>(resolve => { bridgeReady = resolve; setTimeout(() => resolve(false), 3000); });

window.addEventListener("message", (event: MessageEvent) => {
  const result = validateInboundEnvelope(event, {
    self: window,
    expectedOrigin: selfOrigin,
    expectedDirection: "isolated->main",
    expectedNonce: sessionNonce,
  });
  if (!result.ok) return;

  const message = result.message;
  if (message.type === "bridge/hello") {
    sessionNonce = message.nonce;
    sendToIsolated({ type: "bridge/ready" });
    bridgeReady(true);
  } else if (message.type === "webauthn/result") {
    settlePasskey?.(message.requestId, message.result);
  }
});

function sendToIsolated(payload: Parameters<typeof createEnvelope>[2]): void {
  if (sessionNonce === null) return;
  window.postMessage(
    createEnvelope("main->isolated", sessionNonce, payload),
    selfOrigin,
  );
}

const settlePasskey = installWebAuthnInterceptor(window, {
  ready: () => sessionNonce !== null ? Promise.resolve(true) : bridgeReadiness,
  request: (requestId, request) => sendToIsolated({ type: "webauthn/request", requestId, request }),
  cancel: requestId => sendToIsolated({ type: "webauthn/cancel", requestId }),
}, generateNonce);
