import { startCaptureDocument } from './capture-document';
import { CAPTURE_DOCUMENT_PORT } from '@shared/messaging/capture-document';
import { isAgentCaptureMessage, wipeCaptureOutcome } from '@shared/messaging/agent-capture';
import { captureAgentFields } from './agent-capture';
import { startTotpCapture } from './totp-capture';
import { TOTP_CAPTURE_CHANNEL, isTotpVerificationRequest } from '@shared/messaging/totp-capture';
import { startSecretCapture } from './secret-capture';
import { isAgentFrameListRequest } from '@shared/messaging/agent-frame';
import { agentLoginFrameAllowed, visibleLoginFrameUrls } from './agent-frame';
import { isDeferredFillMessage, isDeferredCommitMessage, isDeferredCancelMessage } from '@shared/messaging/agent-deferred';
import { LiveLogin, LIVE_SELECTOR_PREFIX } from './agent-live-login';
import { isLiveInspectMessage, isLiveProbeMessage } from '@shared/messaging/agent-live';
/**
 * Isolated-world content script. It is the enforcement point of the bridge:
 *
 *   main world  <-- window.postMessage (validated) -->  [this]  <-- Port -->  service worker
 *
 * Runs in the extension's isolated world (its globals are hidden from the page).
 * On load it:
 *   1. mints a per-page-load session nonce,
 *   2. opens a Port to the service worker,
 *   3. hands the nonce to the main world via a `bridge/hello`,
 *   4. relays validated main-world messages to the worker, and worker messages
 *      back to the main world.
 *
 * Field detection and the closed-Shadow-DOM inline menu remain value-free. No
 * crypto lives here; the isolated world receives a ready-to-use value only
 * after an explicit selection and after the worker has cleared every gate.
 */

import {
  CONTENT_PORT,
  createEnvelope,
  generateNonce,
  isAgentInjectStepMessage,
  isAgentInjectTransitionMessage,
  isBridgeMessage,
  isFillRequestMessage,
  isSessionLivenessControl,
  isSurfaceStateEvent,
  isTabUrlRequestMessage,
  validateInboundEnvelope,
  type AgentInjectStepMessage,
  type FillOutcome,
} from "@shared/messaging";
import { isCaptureFillRequestMessage } from "@shared/messaging/capture";

import { startPasswordCaptureDetection } from "./capture";
import { startGeneratorSuggestion } from './generator-suggestion';
import {
  createAgentInjectDomAccess,
  inspectAgentInjectTransition,
  performAgentInjectStep,
} from "./agent-inject";
import { performBoundFill } from "./fill";
import { createReconnectingWorkerPort } from "./worker-port";
import { createSessionKeepalive } from "./session-keepalive";
import { inlineAutofillFrameAllowed, startInlineAutofillIfAllowed } from "./inline-autofill";
import { startCredentialCapture } from "./credential-capture";
import { extensionBuildTarget } from "@shared/config/build-target";
import { FIREFOX_LEGACY_FILL_PORT } from "../../shared/messaging/firefox-legacy-fill";
import { startLegacyFirefoxFill } from "./firefox-legacy-fill";
import { startMcpHandoverBridge } from './mcp-handover';
import { startShareSaveBridge } from './share-save';
import { sharePageRequest } from '../../shared/messaging/share-save';
import { isFederatedSignInRefresh } from '../../shared/messaging/federated-signin';
import { startFederatedSignIn } from './federated-signin';
import { startOneClick } from './one-click';
import { PasskeyController } from './passkey';
import { PasskeyNotice } from './passkey-notice';
import { closeInlineCaptureReview, openInlineCaptureReview } from './capture-review-host';
import { PASSKEY_CHANNEL } from '../../shared/messaging/passkey';
import { DEFAULT_UI_PREFERENCES, UI_PREFERENCES_STORAGE_KEY, parseUiPreferences, resolveUiLocale } from '@shared/config/ui-preferences';

// Reload destroys the old isolated world but can leave its closed-shadow hosts
// in the page. This module runs once in the new world, before creating any UI.
// Tags identify presentation debris only; they grant no messaging authority.
for (const host of document.querySelectorAll('palladin-autofill, palladin-capture')) host.remove();

const sessionNonce = generateNonce();
const documentId = generateNonce();
const selfOrigin = window.location.origin;

let port: ReturnType<typeof createReconnectingWorkerPort>;
let secretCapture: ReturnType<typeof startSecretCapture> | null = null;
let totpCapture: ReturnType<typeof startTotpCapture> | null = null;
const sessionKeepalive = createSessionKeepalive(
  (message) => port.postMessage(message),
  {
    setInterval: (callback, intervalMs) => globalThis.setInterval(callback, intervalMs),
    clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
  },
);

port = createReconnectingWorkerPort(
  () => chrome.runtime.connect({ name: CONTENT_PORT }),
  (raw) => {
    if (isSessionLivenessControl(raw)) {
      sessionKeepalive.setEnabled(raw.enabled);
      if (raw.enabled && !secretCapture && window.location.protocol === "https:") secretCapture = startSecretCapture(document, documentId);
      if (raw.enabled && !totpCapture && window.top === window && window.location.protocol === "https:") totpCapture = startTotpCapture(document, documentId);
      return;
    }
    if (isBridgeMessage(raw) && raw.type === 'share-save/response') {
      shareSaveResponses.get(raw.response.requestId)?.(raw.response);
      return;
    }
    if (isBridgeMessage(raw) && raw.type === 'mcp-handover/response') {
      mcpHandover?.answer(raw.response);
      return;
    }
    if (!isBridgeMessage(raw)) return;
    window.postMessage(
      createEnvelope("isolated->main", sessionNonce, raw),
      selfOrigin,
    );
  },
  () => {
    let message = "";
    try {
      message = chrome.runtime.lastError?.message ?? "";
      if (!chrome.runtime.id) return "context-invalidated";
    } catch {
      return "context-invalidated";
    }
    if (/extension context invalidated/i.test(message)) return "context-invalidated";
    return /back\/forward cache/i.test(message) ? "bfcache" : "worker";
  },
  () => { secretCapture?.stop(); secretCapture = null; totpCapture?.stop(); totpCapture = null; },
);
const shareSaveResponses = new Map<string, (value: unknown) => void>();
if (window === window.top) {
  startShareSaveBridge(window, message => new Promise((resolve, reject) => {
    const parsed = sharePageRequest.safeParse(message);
    if (!parsed.success) { reject(new Error('Invalid share request')); return; }
    const timer = setTimeout(() => { shareSaveResponses.delete(parsed.data.requestId); reject(new Error('Share bridge timeout')); }, 9_000);
    shareSaveResponses.set(parsed.data.requestId, response => { clearTimeout(timer); shareSaveResponses.delete(parsed.data.requestId); resolve(response); });
    try { port.postMessage({ type: 'share-save/request', request: parsed.data }); }
    catch (error) { clearTimeout(timer); shareSaveResponses.delete(parsed.data.requestId); reject(error); }
  }), async requestId => {
    const opened = await openInlineCaptureReview(document, documentId, 'share', requestId);
    if (!opened) try { port.postMessage({ type: 'share-save/abandon', requestId }); } catch { /* The worker clears the handoff with this document. */ }
    return opened;
  });
}
const mcpHandover = window === window.top ? startMcpHandoverBridge(window, request => port.postMessage({ type: 'mcp-handover/request', request })) : null;
const passwordCapture = startPasswordCaptureDetection(
  document,
  () => window.location.href,
  documentId,
  (message) => {
    // Shape-only observation: candidate id + kind. No page value crosses.
    void chrome.runtime.sendMessage(message).catch(() => undefined);
  },
  window.top === window,
);
const inlineAutofill = startInlineAutofillIfAllowed(document, documentId);
const generatorSuggestion = window.top === window && window.location.protocol === 'https:'
  ? startGeneratorSuggestion(document, documentId, passwordCapture.controller) : null;
passwordCapture.controller.trustOverlay(element => generatorSuggestion?.isOwnedSurface(element) ?? false);
let credentialCapture = window.top === window && window.location.protocol === "https:"
  ? startCredentialCapture(document, documentId) : null;
const startTopFrameOneClick = (): ReturnType<typeof startOneClick> | null => window.top === window && window.location.protocol === "https:"
  ? startOneClick(document, documentId, (element) => (inlineAutofill?.isOwnedSurface(element) ?? false)
    || (generatorSuggestion?.isOwnedSurface(element) ?? false)
    || (credentialCapture?.isOwnedSurface(element) ?? false)
    || (federatedSignIn?.isOwnedSurface(element) ?? false)) : null;
let oneClick = startTopFrameOneClick();
const startTopFrameSignIn = (): ReturnType<typeof startFederatedSignIn> | null => window.top === window && window.location.protocol === "https:"
  ? startFederatedSignIn(document, documentId, (element) => (inlineAutofill?.isOwnedSurface(element) ?? false)
    || (generatorSuggestion?.isOwnedSurface(element) ?? false)
    || (credentialCapture?.isOwnedSurface(element) ?? false)
    || (oneClick?.isOwnedSurface(element) ?? false),
    (items, choose) => oneClick?.takeSuggestions(items, choose) ?? false) : null;
let federatedSignIn = startTopFrameSignIn();
secretCapture = window.location.protocol === 'https:' ? startSecretCapture(document, documentId) : null;
totpCapture = window.top === window && window.location.protocol === 'https:' ? startTotpCapture(document, documentId) : null;
if (extensionBuildTarget === 'firefox' && window.location.protocol === 'https:') {
  startCaptureDocument(window, documentId, () => chrome.runtime.connect({ name: CAPTURE_DOCUMENT_PORT }),
    request => isTotpVerificationRequest(request) ? totpCapture?.currentUri() ?? null : passwordCapture.controller.fill(request),
    () => { void credentialCapture?.refresh(); void secretCapture?.refresh(); void totpCapture?.refresh(); federatedSignIn?.refreshPrompt(); });
}
// WebAuthn is answered only in a top-level HTTPS document; frames and other pages keep the browser's own.
let passkeyNotice: PasskeyNotice | null = null;
const passkeys = window.top === window && window.location.protocol === 'https:' ? new PasskeyController({
  documentId,
  send: command => chrome.runtime.sendMessage(command),
  reply: (requestId, result) => window.postMessage(createEnvelope('isolated->main', sessionNonce, { type: 'webauthn/result', requestId, result }), selfOrigin),
  surface: events => {
    const notice = new PasskeyNotice(document, events);
    passkeyNotice = notice;
    const apply = (raw: unknown) => {
      const preferences = parseUiPreferences(raw);
      notice.setAppearance(resolveUiLocale(preferences.language, chrome.i18n.getUILanguage()), preferences.theme);
    };
    apply(DEFAULT_UI_PREFERENCES);
    void chrome.storage.local.get(UI_PREFERENCES_STORAGE_KEY).then(values => apply(values[UI_PREFERENCES_STORAGE_KEY])).catch(() => undefined);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && UI_PREFERENCES_STORAGE_KEY in changes) apply(changes[UI_PREFERENCES_STORAGE_KEY]?.newValue);
    });
    return notice;
  },
  refreshSuggestions: () => inlineAutofill?.invalidateSuggestions(),
  openSaveReview: (requestId, onClosed) => openInlineCaptureReview(document, documentId, 'passkey', requestId, undefined, onClosed),
  closeSaveReview: closeInlineCaptureReview,
}) : null;
window.addEventListener('pagehide', () => passkeys?.stop());

const agentInjectDom = createAgentInjectDomAccess(
  document,
  (element) => (inlineAutofill?.isOwnedSurface(element) ?? false)
    || (generatorSuggestion?.isOwnedSurface(element) ?? false)
    || (credentialCapture?.isOwnedSurface(element) ?? false)
    || (federatedSignIn?.isOwnedSurface(element) ?? false)
    || (oneClick?.isOwnedSurface(element) ?? false)
    || (secretCapture?.isOwnedSurface(element) ?? false)
    || (totpCapture?.isOwnedSurface(element) ?? false)
    || (passkeyNotice?.isOwnedSurface(element) ?? false),
);

// Chrome may leave old observers alive without notifying their invalidated Port.
// Reinjection removes stale hosts, which triggers this value-free lifecycle check.
let contextInvalidated = false;
const contextObserver = new MutationObserver(() => {
  try { if (chrome.runtime.id) return; }
  catch { /* The browser discarded this extension context. */ }
  contextInvalidated = true;
  contextObserver.disconnect();
  for (const controller of [sessionKeepalive, passwordCapture, inlineAutofill,
    generatorSuggestion, credentialCapture, secretCapture, totpCapture, federatedSignIn, oneClick]) {
    try { controller?.stop(); }
    catch { /* An invalidated browser API must not strand the other controllers. */ }
  }
  credentialCapture = null; secretCapture = null; totpCapture = null; federatedSignIn = null; oneClick = null;
});
contextObserver.observe(document, { childList: true, subtree: true });

const liveLogin = new LiveLogin(document, documentId, () => window.location.href, () => agentLoginFrameAllowed(window), agentInjectDom);

if (extensionBuildTarget === "firefox" && window === window.top && location.protocol === "https:") {
  startLegacyFirefoxFill(window, documentId, () => chrome.runtime.connect({ name: FIREFOX_LEGACY_FILL_PORT }),
    () => { void chrome.runtime.lastError; }, request => {
      return inlineAutofill?.performFillRequest(request)
        ?? performBoundFill(document, request, window.location.href, documentId);
    }, () => inlineAutofill?.retryAutomaticFill());
}

// Fill requests arrive as a direct, tab-addressed runtime message from the
// worker (never the page). We perform the DOM write here in the isolated world
// and reply with the outcome. The secret value stays in this world — it is
// written into the page's inputs but is NEVER forwarded to the main-world script
// (see the Port relay below, which explicitly excludes fill traffic).
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.channel === PASSKEY_CHANNEL && message?.type === 'settled') {
    if (_sender.id === chrome.runtime.id && _sender.tab === undefined) passkeys?.settled(message);
    return undefined;
  }
  if (message?.type === 'secret-capture/notice') {
    if (_sender.id === chrome.runtime.id && _sender.tab === undefined && window.top === window) void secretCapture?.refresh();
    return undefined;
  }
  if (isTotpVerificationRequest(message)) {
    sendResponse(_sender.id === chrome.runtime.id && _sender.tab === undefined ? totpCapture?.currentUri() ?? null : null);
    return undefined;
  }
  if (message && typeof message === 'object' && message.channel === TOTP_CAPTURE_CHANNEL && message.type === 'scan-page') {
    if (_sender.id !== chrome.runtime.id || _sender.tab !== undefined || !totpCapture) { sendResponse(false); return undefined; }
    void totpCapture.scan().then(sendResponse).catch(() => sendResponse(false)); return true;
  }
  if (isAgentFrameListRequest(message)) {
    sendResponse(_sender.id === chrome.runtime.id && _sender.tab === undefined
      ? visibleLoginFrameUrls(document, agentInjectDom) : null);
    return undefined;
  }
  if (isDeferredFillMessage(message) || isDeferredCommitMessage(message) || isDeferredCancelMessage(message)) {
    if (_sender.id !== chrome.runtime.id || _sender.tab !== undefined) { sendResponse(null); return undefined; }
    if (isDeferredFillMessage(message)) {
      void liveLogin.fillDeferred(message).then(sendResponse).catch(() => { liveLogin.clear(); sendResponse(null); }).finally(() => wipeStepValues(message));
      return true;
    }
    if (isDeferredCommitMessage(message)) { sendResponse(liveLogin.commitDeferred(message)); return undefined; }
    liveLogin.cancelDeferred(message.pendingId); sendResponse({ ok: true }); return undefined;
  }

  if (isLiveProbeMessage(message)) {
    if (_sender.id !== chrome.runtime.id || _sender.tab !== undefined || message.documentId !== documentId) { sendResponse(null); return undefined; }
    try { sendResponse(liveLogin.probe(message.targetUrl)); }
    catch { liveLogin.clear(); sendResponse(null); }
    return undefined;
  }
  if (isLiveInspectMessage(message)) {
    if (_sender.id !== chrome.runtime.id || _sender.tab !== undefined || message.documentId !== documentId) { sendResponse(null); return undefined; }
    try { sendResponse(liveLogin.inspect(message.targetUrl)); }
    catch { liveLogin.clear(); sendResponse(null); }
    return undefined;
  }

  if (isSurfaceStateEvent(message)) {
    if (message.type === "surface/vault-changed") {
      inlineAutofill?.handleVaultChanged();
      oneClick?.vaultChanged();
    } else {
      inlineAutofill?.handleSessionChanged(message.status);
      if (message.status !== "unlocked") generatorSuggestion?.hide();
    }
    if (message.type === "surface/session-changed") {
      void credentialCapture?.refresh();
      oneClick?.sessionChanged(message.status === "unlocked");
      passkeys?.sessionChanged(message.status === "unlocked");
      federatedSignIn?.sessionChanged(message.status === "unlocked");
      if (message.status === "unlocked" && !secretCapture && window.location.protocol === "https:") {
        secretCapture = startSecretCapture(document, documentId);
      }
      void secretCapture?.refresh(message.status === "unlocked");
      totpCapture?.stop(); totpCapture = null;
      if (message.status === 'unlocked' && window.top === window && window.location.protocol === 'https:') totpCapture = startTotpCapture(document, documentId);
    }
    return undefined;
  }
  if (isFederatedSignInRefresh(message)) {
    if (_sender.id === chrome.runtime.id && _sender.tab === undefined) federatedSignIn?.refreshPrompt();
    return undefined;
  }
  if (isTabUrlRequestMessage(message)) {
    sendResponse({ url: window.location.href, documentId });
    return undefined;
  }
  if (isCaptureFillRequestMessage(message)) {
    sendResponse(passwordCapture.controller.fill(message));
    return undefined;
  }
  if (isAgentInjectTransitionMessage(message)) {
    sendResponse(inspectAgentInjectTransition(
      document,
      message.selector,
      message.expectedDomain,
      () => window.location.href,
      agentInjectDom,
    ));
    return undefined;
  }
  if (isAgentCaptureMessage(message)) {
    if (_sender.id !== chrome.runtime.id || _sender.tab !== undefined || window.top !== window) { sendResponse(null); return undefined; }
    const result = captureAgentFields(document, message, documentId, () => window.location.href);
    try { sendResponse(result); } finally { wipeCaptureOutcome(result); }
    return undefined;
  }
  if (isAgentInjectStepMessage(message)) {
    if (_sender.id !== chrome.runtime.id || _sender.tab !== undefined) { wipeStepValues(message); sendResponse(null); return undefined; }
    try {
      if (message.step.fields.some(field => field.selector.startsWith(LIVE_SELECTOR_PREFIX))) {
        sendResponse(liveLogin.fill(message));
        return undefined;
      }
      sendResponse(performAgentInjectStep(
        document,
        message,
        documentId,
        () => window.location.href,
        agentInjectDom,
      ));
    } catch {
      sendResponse({ ok: false, outcome: "provider-unavailable" });
    } finally {
      wipeStepValues(message);
    }
    return undefined;
  }
  if (!isFillRequestMessage(message)) return undefined;
  if (message.loginTargetId !== null && !inlineAutofillFrameAllowed(document)) {
    sendResponse({ ok: false, reason: 'target-changed' } satisfies FillOutcome);
    return undefined;
  }
  const outcome: FillOutcome = oneClick?.performFillRequest(message) ?? inlineAutofill?.performFillRequest(message)
    ?? performBoundFill(document, message, window.location.href, documentId);
  oneClick?.popupFillCompleted(outcome);
  sendResponse(outcome);
  return undefined;
});

function wipeStepValues(message: Pick<AgentInjectStepMessage, 'values'>): void {
  for (const field of message.values) (field as { value: string }).value = "";
}

// Main world -> worker: accept only messages we can attribute to this frame and
// this page load, then forward the unwrapped payload to the worker.
window.addEventListener("message", (event: MessageEvent) => {
  const result = validateInboundEnvelope(event, {
    self: window,
    expectedOrigin: selfOrigin,
    expectedDirection: "main->isolated",
    expectedNonce: sessionNonce,
  });
  if (!result.ok) return;
  const message = result.message;
  // WebAuthn traffic is answered here and on the document-bound runtime channel, never relayed on the Port.
  if (message.type === 'webauthn/request') {
    if (passkeys) passkeys.request(message.requestId, message.request);
    else window.postMessage(createEnvelope('isolated->main', sessionNonce, { type: 'webauthn/result', requestId: message.requestId, result: { status: 'fallback' } }), selfOrigin);
    return;
  }
  if (message.type === 'webauthn/cancel') { passkeys?.cancel(message.requestId); return; }
  if (message.type === 'webauthn/result') return;
  port.postMessage(message);
});

// Chrome closes extension Ports when a document enters BFCache. The document
// and content-script state survive, so restore a fresh worker registration when
// the same page returns instead of logging an unchecked runtime.lastError.
window.addEventListener("pageshow", (event: PageTransitionEvent) => {
  if (event.persisted && !contextInvalidated) {
    port.reconnect();
    if (window.location.protocol === "https:") secretCapture = startSecretCapture(document, documentId);
    if (window.top === window && window.location.protocol === "https:") {
      credentialCapture = startCredentialCapture(document, documentId);
      totpCapture = startTotpCapture(document, documentId);
      oneClick = startTopFrameOneClick();
      federatedSignIn = startTopFrameSignIn();
    }
  }
});

window.addEventListener("pagehide", () => sessionKeepalive.stop());
window.addEventListener("pagehide", () => { secretCapture?.stop(); secretCapture = null; totpCapture?.stop(); totpCapture = null; });
window.addEventListener("pagehide", () => { credentialCapture?.stop(); credentialCapture = null; });
window.addEventListener("pagehide", () => { federatedSignIn?.stop(); federatedSignIn = null; });
window.addEventListener("pagehide", () => { oneClick?.stop(); oneClick = null; });
window.addEventListener("unload", () => inlineAutofill?.stop(), { once: true });
window.addEventListener('unload', () => generatorSuggestion?.stop(), { once: true });

// Handshake: hand the session nonce to the main-world slot so it can talk back.
window.postMessage(
  createEnvelope("isolated->main", sessionNonce, {
    type: "bridge/hello",
    nonce: sessionNonce,
  }),
  selfOrigin,
);
