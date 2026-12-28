/**
 * Pure routing for messages arriving at the service worker over the content
 * Port. Kept side-effect-free and testable: given a message, return the reply to
 * post back (or `null` for fire-and-forget). The page-facing bridge never owns
 * user-session activity or agent authorization.
 */

import type { BridgeMessage } from "@shared/messaging";

export function routePortMessage(message: BridgeMessage): BridgeMessage | null {
  switch (message.type) {
    case "bridge/ping":
      return { type: "bridge/pong", at: message.at };
    case "bridge/hello":
    case "bridge/ready":
    case "bridge/pong":
      // Handshake / ack traffic — nothing to answer.
      return null;
    case "webauthn/request":
    case "webauthn/cancel":
    case "webauthn/result":
      // Passkey requests travel on the document-bound runtime channel, never this Port.
      return null;
    case 'share-save/request':
    case 'share-save/response':
    case 'share-save/abandon':
    case 'mcp-handover/request':
    case 'mcp-handover/response':
      // The worker entry point handles these with sender binding and an async reply.
      return null;
    default: {
      const _exhaustive: never = message;
      return _exhaustive;
    }
  }
}
