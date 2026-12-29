import { deferUntilCryptoCore, initCryptoCore, runtimeMessageAfterCryptoCore } from "@shared/crypto/core";
import { UPDATE_READY_KEY } from "@shared/config/extension-update";
import { restoreContentScripts } from './restore-content-scripts';
import { isCaptureDetectedMessage } from '@shared/messaging/capture';
import { CAPTURE_DOCUMENT_PORT } from '@shared/messaging/capture-document';
import { captureDocumentRoutes, resolveCaptureSource, currentCaptureDocument, onCaptureRouteConnected, onCaptureRouteRetired } from './capture/document-route-runtime';
import { captureDocumentKey } from './capture/document-identity';
import { emptyPopupView, type PopupViewState } from '@shared/messaging/popup-view';
import type { SecretCaptureSource } from './capture/secret-coordinator';
import { activePageTab } from './active-page-tab';
import { createInlineCaptureReviewRuntime, verifyInlineReviewFrame } from './capture/inline-review-runtime';
import { matchesInlineCapture, dispatchInlineCapture } from './capture/inline-review-dispatch';
import { resolveCaptureNoticeIcon } from './capture/notice-icon';
import { dispatchNativeLoginCapture } from './capture/native-login';
import { isNativeLoginCaptureCommand } from '@shared/messaging/native-login-capture';
import { isManualEntrySaveInput } from './vault/commands';
import { isTotpContentCommand, isTotpPopupCommand } from '@shared/messaging/totp-capture';
import { handleTotpContent, handleTotpPopup, totpCaptureCoordinator, totpSessionGeneration, publishTotpInvalidation, clearTotpObservation } from './capture/totp-runtime';
import { dispatchSecretCapturePopup } from './capture/secret-dispatch';
import { isSecretCaptureContentCommand } from '@shared/messaging/secret-capture';
import { currentSecretCaptureDocument, secretCaptureCoordinator, secretCaptureFrames, handleSecretCaptureContent, handleSecretCapturePopup, publishSecretCaptureInvalidation } from './capture/secret-runtime';
import { PopupViewStore } from "./popup-view";
import { shareSource } from './share-save/source';
import { isConnectionCommand, handleConnectionCommand, saveConnectionSharingPreference } from "./config/connection-commands";
import { activePanelUrl, mcpHandover, workspaceService } from './workspace/runtime';
import { isPanelSender } from './mcp/handover';
import { MCP_HANDOVER_CHANNEL } from '../shared/messaging/mcp-handover';
import { automaticFillSession } from './session/automatic-fill-session';
import { isSharedUnlockLinkSettingsCommand } from '../shared/messaging/shared-unlock-link-settings';
import { handleSharedUnlockLinkSettings } from './shared-unlock/link-settings-runtime';
import { isSurfaceActivity } from "../shared/messaging/surface-activity";
import { isSharedUnlockSettingsCommand } from '../shared/messaging/shared-unlock-settings';
import { handleSharedUnlockSettings } from './shared-unlock/settings-runtime';
import { coordinateSharedUnlockBrowser } from "./shared-unlock/browser-runtime";
import { sharedUnlockCompletionNotice } from './shared-unlock/completion-notice';
import { SHARED_UNLOCK_NOTICE_PORT } from '../shared/messaging/shared-unlock-notice';
import { passkeyContentCommand } from '../shared/messaging/passkey';
import { passkeyRequests } from './passkey/runtime';
/**
 * Service worker entry point (MV3). Bootstrap only: it wires the content Port,
 * the popup command channel, the session lifecycle, and the sync + auto-lock
 * alarms. All crypto and key custody live in the session module; this file just
 * connects Chrome's events to it. Nothing security-sensitive is decided here on
 * the strength of a page-originated message — fills stay gated downstream.
 */

import {
  CONTENT_PORT,
  SESSION_LIVENESS_PORT,
  isBridgeMessage,
  isInlineAutofillCommand,
  isSessionLivenessPing,
  isTabUrlResponse,
  TAB_URL_REQUEST_CHANNEL,
  sessionChanged,
  vaultChanged,
} from "@shared/messaging";
import {
  isRequiredServerOrigin,
  serverPermissionOrigin,
} from "@shared/config/server";
import { loadInlineIcon } from "./vault/inline-icon";
import { env } from "./config/env";
import { createFormCompatibilityReporter } from "./telemetry/form-compatibility";
import { openCapturePopup } from "@shared/browser/popup";
import { isCredentialCaptureCommand } from "@shared/messaging/credential-capture";
import { isCaptureSettingsCommand } from "@shared/messaging/capture-settings";
import { isGeneratePasswordCommand, isGeneratorPreviewCommand } from '@shared/messaging/capture';
import { handleGeneratePassword, handleGeneratorPreview, captureCoordinator } from './capture/runtime';
import { handleCaptureSettings } from "./capture/settings-runtime";
import { credentialCaptureCoordinator, credentialCaptureSource } from "./capture/credential-runtime";
import { isFederatedSignInCommand } from "@shared/messaging/federated-signin";
import { federatedSignIn, federatedSignInSource } from "./signin/runtime";
import { OneClickRuns } from "./signin/one-click";
import { forgetLoginAddressReports, loginAddresses, syncLoginAddresses } from "./signin/login-address-runtime";
import { isOneClickCommand } from "@shared/messaging/one-click";

import { startChromiumSharedUnlockBrowser } from "./shared-unlock/chromium-browser";
import { startFirefoxSharedUnlockBrowser } from "./shared-unlock/firefox-browser";
import { startSafariSharedUnlockBrowser } from "./shared-unlock/safari-browser";
import { startNativeAgentBridge } from "./agent/bootstrap";
import { handleNativeAgentAlarm } from "./agent/runtime";
import { applyBadge } from "./badge";
import { InboxAttention, isInboxSeenMessage } from "./inbox-attention";
import {
  handleServerConfigRuntimeMessage,
  isServerConfigCommand,
} from "./config/server-commands";
import { ServerOperationBarrier } from "./config/server-operation-barrier";
import { initializeServerConfig, serverConfig } from "./config/server-runtime";
import {
  handleCaptureContentRuntimeMessage,
  handleCapturePopupRuntimeMessage,
} from "./capture/runtime";
import { routePortMessage } from "./router";
import { openOnboardingAfterInstall } from "./onboarding";
import { extensionConnect } from "./extension-connect/runtime";
import { PANEL_CONNECT_UI_PORT } from "../shared/messaging/panel-connect";
import { handleRuntimeMessage } from "./session/commands";
import { SessionLivenessPublisher } from "./session/liveness";
import { ensureActiveTabSessionLiveness } from "./session/active-tab-liveness";
import { sessionAutoLock, sessionManager } from "./session/runtime";
import { registerTopFrameDocument } from "./tab-documents";
import { browserDocumentIdForTab, verifyLiveShareDocument } from './tab-documents';
import { sharePageResponse, SHARE_SAVE_CHANNEL, SHARE_SAVE_FRAME_CHANNEL } from '../shared/messaging/share-save';
import { dispatchShareFrame, matchesShareFrame, shareTarget } from './share-save/frame';
import { ShareSaveCoordinator } from './share-save/coordinator';
import { sharedCopySecret } from './vault/shared-copy';
import { hasVaultManagePermission } from './capture/permissions';
import { logger } from "./telemetry/logger";
import { isTrustedExtensionPage } from "./trusted-sender";
import { fillInlineSelectedEntry, handleVaultRuntimeMessage } from "./vault/commands";
import {
  handleInlineAutofillContentMessage,
  inlineAutofillSource,
} from "./vault/inline-runtime";
import { forgetUsageAfter, inlineAutofillRecency, syncEntryUsage } from "./vault/inline-recency-runtime";
import { credentialWriter, clipboardGuard, vaultCommandDeps, vaultData } from "./vault/runtime";
import { legacyFirefoxDocuments } from "./vault/firefox-legacy-runtime";
import { FIREFOX_LEGACY_FILL_PORT } from "../shared/messaging/firefox-legacy-fill";
import {
  VaultInvalidationCoordinator,
  VaultRealtimeConnection,
} from "./vault/realtime-sync";

const SYNC_ALARM = "palladin.sync";
const SYNC_PERIOD_MINUTES = 15;
const serverOperations = new ServerOperationBarrier();
const sessionLiveness = new SessionLivenessPublisher();
const SESSION_NOTICE_KEY = "palladin.one-click.session-notice-at.v1";
const oneClickRuns = new OneClickRuns({
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
  getStatus: () => sessionManager.getStatus(),
  getMetadata: () => vaultData.getMetadata(),
  reportMissingPrompt: (url) => reportFormCompatibility(url, "signin-prompt-missing"),
  lastSessionNotice: async () => {
    const value: unknown = (await chrome.storage.session.get(SESSION_NOTICE_KEY))[SESSION_NOTICE_KEY];
    return typeof value === "number" ? value : null;
  },
  rememberSessionNotice: (at) => chrome.storage.session.set({ [SESSION_NOTICE_KEY]: at }),
  addresses: loginAddresses,
  filledEntry: (tabId, url) => inlineAutofillRecency.preferredForTab(tabId, url),
  openAddress: async (source, url) => {
    if (browserDocumentIdForTab(source.id) !== source.browserDocumentId) return false;
    await chrome.tabs.update(source.id, { url });
    return true;
  },
});
const shareSave = new ShareSaveCoordinator({
  now: () => Date.now(),
  keys: () => sessionManager.getKeys(),
  userId: () => sessionManager.getUserId(),
  apiUrl: () => serverConfig.apiUrl,
  canManage: async () => hasVaultManagePermission(await sessionManager.getAccessToken()),
  currentSource: (source) => verifyLiveShareDocument(source,
    () => chrome.tabs.sendMessage(source.tabId,
      { channel: TAB_URL_REQUEST_CHANNEL }, { documentId: source.documentId }), isTabUrlResponse),
  onExpired: source => inlineCaptureReview.revokeTab(source.tabId),
  vaults: () => vaultData.sharedCopyVaults(),
  save: async (snapshot, vaultId, assertCurrent, onRequest) => {
    const secret = sharedCopySecret(snapshot);
    const result = await vaultData.saveSharedCopy(secret, vaultId, assertCurrent, onRequest);
    if (result.status !== 'saved') return false;
    publishSurfaceState(vaultChanged());
    return true;
  },
});

const vaultInvalidations = new VaultInvalidationCoordinator({
  apply: (vaultId, removed) => withServerOperation(
    () => vaultData.applyRealtimeInvalidation(vaultId, removed),
  ),
  changed: () => publishSurfaceState(vaultChanged()),
});
function publishWorkspaceChanged(): void {
  void chrome.runtime.sendMessage({ type: 'workspace/changed' }).catch(() => undefined);
}
const inboxAttention = new InboxAttention({
  action: chrome.action,
  pendingRequests: async () => {
    const [grants, submissions] = await Promise.all([
      workspaceService.handle({ type: 'workspace/grant-summary' }),
      workspaceService.handle({ type: 'workspace/submissions', state: 'pending' }),
    ]);
    if (!grants?.ok || !grants.data || !('pending' in grants.data)) return null;
    // Without submission review permission the list is forbidden; grants still count.
    const pendingSubmissions = submissions?.ok && submissions.data && 'items' in submissions.data ? submissions.data.items.length : 0;
    return grants.data.pending + pendingSubmissions;
  },
});
const vaultRealtime = new VaultRealtimeConnection({
  workspaceChanged: publishWorkspaceChanged,
  notification: () => inboxAttention.notified(),
  apiUrl: () => serverConfig.apiUrl,
  accessToken: () => sessionManager.getAccessToken(),
  invalidation: (raw) => vaultInvalidations.accept(raw),
  connectivity: (connected) => vaultData.setRealtimeConnected(connected),
  repair: () => runServerOperation(
    () => vaultData.repair().then(() => publishSurfaceState(vaultChanged())),
    "vault repair after realtime reconnect failed",
  ),
});
/** Re-read the session state and clear any stale Chromium text badge. */
function refreshBadge(): void {
  void sessionManager
    .getStatus()
    .then((status) => applyBadge(chrome.action, status))
    .catch(() => logger.warn("badge refresh failed"));
}

/**
 * Invalidate extension-owned UI and content surfaces. Lifecycle
 * events are value-free. `runtime.sendMessage` updates popup/side-panel pages;
 * the tab delivery wakes already-mounted inline autofill controllers, including
 * Apple's same-origin sign-in iframe.
 */
function publishSurfaceState(event: ReturnType<typeof sessionChanged> | ReturnType<typeof vaultChanged>): void {
  void chrome.runtime.sendMessage(event).catch(() => undefined);
  void chrome.tabs.query({}).then(async (tabs) => {
    await Promise.all(tabs.map(async (tab) => {
      if (typeof tab.id !== "number") return;
      await chrome.tabs.sendMessage(tab.id, event).catch(() => undefined);
    }));
  }).catch(() => undefined);
}

function runServerOperation(operation: () => Promise<void>, warning: string): void {
  const lease = serverOperations.tryAcquire();
  if (lease === null) return;
  void operation()
    .catch(() => logger.warn(warning))
    .finally(() => lease.release());
}

async function withServerOperation<T>(operation: () => Promise<T>): Promise<T> {
  const lease = serverOperations.tryAcquire();
  if (lease === null) throw new Error("Server change in progress");
  try {
    return await operation();
  } finally {
    lease.release();
  }
}

function unavailableDuringServerChange(raw: unknown): unknown {
  const type = typeof raw === "object" && raw !== null
    ? (raw as Record<string, unknown>)["type"]
    : null;
  if (typeof type !== "string") return null;
  if (type.startsWith("session/")) {
    return { ok: false, code: "network", message: "Server change in progress" };
  }
  if (type.startsWith("vault/") || type.startsWith("workspace/")) {
    return { ok: false, code: "network", message: "Server change in progress" };
  }
  if (type.startsWith("capture/")) {
    return { ok: false, code: "unavailable", message: "Server change in progress" };
  }
  return null;
}

const popupView = new PopupViewStore();
async function openCaptureDestination(source: SecretCaptureSource, state: PopupViewState): Promise<boolean> {
  const tab = await activePageTab();
  if (tab?.id !== source.tabId || tab.windowId === undefined || !await currentSecretCaptureDocument(source)) return false;
  const snapshot = popupView.handle({ type: 'popup/view/get' });
  if (!snapshot) return false;
  if (!popupView.handle({ type: 'popup/view/set', generation: snapshot.generation, state })) return false;
  const opened = await openCapturePopup(tab.windowId);
  if (!opened) popupView.handle({ type: 'popup/view/set', generation: snapshot.generation, state: snapshot.state ?? emptyPopupView() });
  return opened;
}
const inlineCaptureReview = createInlineCaptureReviewRuntime({
  runtimeId: chrome.runtime.id,
  frameUrl: chrome.runtime.getURL('src/capture-review/index.html'),
  sessionGeneration: totpSessionGeneration,
  current: async source => !!sessionManager.getKeys()
    && (await activePageTab())?.id === source.tabId && await currentSecretCaptureDocument(source),
  resolveSource: resolveCaptureSource,
  verifyFrameParent: (frame, source) => source.legacyRouteId ? currentCaptureDocument(source) : verifyInlineReviewFrame(frame, source),
  candidate: async (kind, id, source) => kind === 'share' ? matchesShareFrame(shareSave, id, source) : matchesInlineCapture(kind, id, source),
  refusal: async (kind, id) => kind === 'secret' ? secretCaptureCoordinator.refusal(id) : { status: 'stale' },
  dispatch: (command, source, id, authorized) => command.kind === 'share' && 'channel' in command.command && command.command.channel === SHARE_SAVE_FRAME_CHANNEL
    ? dispatchShareFrame(shareSave, command.command, source, id, authorized) : dispatchInlineCapture(command, source, id, authorized),
  // Closing the window without an answer cancels the handoff, so the page can offer the web-account save.
  abandoned: (kind, id, source) => { const target = kind === 'share' ? shareTarget(source) : null; if (target) shareSave.cancel(id, target); },
  navigateDraft: (kind, id, source) => kind === 'passkey' || kind === 'share' ? Promise.resolve(false) : openCaptureDestination(source, { ...emptyPopupView(), view: 'capture', pendingCapture: {kind,id} }),
  navigateSaved: (receipt, source) => openCaptureDestination(source, { ...emptyPopupView(), selected: {id:receipt.entryId,vaultId:receipt.vaultId} }),
  withOperation: withServerOperation,
  apiUrl: () => serverConfig.apiUrl,
  onSaved() {
    publishLoginCaptureInvalidation();
    publishTotpInvalidation();
    void chrome.runtime.sendMessage({ type: 'secret-capture/available' }).catch(() => undefined);
  },
});
onCaptureRouteConnected(source => {
  if (source.frameId !== 0) return;
  credentialCaptureCoordinator.documentConnected(source.tabId, captureDocumentKey(source), source.url);
  void chrome.tabs.get(source.tabId).then(async tab => {
    if (await currentCaptureDocument(source)) await federatedSignIn.documentConnected(source.tabId, source.url, tab.openerTabId);
  }).catch(() => undefined);
});
onCaptureRouteRetired((tabId, routeId, frameId) => {
  const key = `legacy:${routeId}`;
  captureCoordinator.clearDocument(tabId, key);
  credentialCaptureCoordinator.documentDisconnected(tabId, key);
  publishSecretCaptureInvalidation(secretCaptureCoordinator.disconnected(tabId, key));
  if (totpCaptureCoordinator.clearDocument(tabId, key)) publishTotpInvalidation();
  if (frameId === 0) { publishLoginCaptureInvalidation(tabId); inlineCaptureReview.revokeTab(tabId); }
});
chrome.tabs.onRemoved.addListener(tabId => captureDocumentRoutes?.retire(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.url) captureDocumentRoutes?.retire(tabId); });
chrome.tabs.onReplaced.addListener((_added, removed) => captureDocumentRoutes?.retire(removed));
sessionManager.hooks.onTerminating(() => inlineCaptureReview.clear());
sessionManager.hooks.onLocked(() => inlineCaptureReview.clear());
sessionManager.hooks.onTerminating(() => passkeyRequests.clear());
sessionManager.hooks.onLocked(() => passkeyRequests.clear());
chrome.tabs.onRemoved.addListener(tabId => passkeyRequests.clearTab(tabId));
chrome.tabs.onRemoved.addListener(tabId => inlineCaptureReview.revokeTab(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.url) inlineCaptureReview.revokeTab(tabId); });
function publishLoginCaptureInvalidation(tabId?: number): void {
  void chrome.runtime.sendMessage({ type: 'login-capture/invalidated', ...(tabId === undefined ? {} : { tabId }) }).catch(() => undefined);
}
sessionManager.hooks.onTerminating(() => publishLoginCaptureInvalidation());
sessionManager.hooks.onLocked(() => publishLoginCaptureInvalidation());
chrome.tabs.onRemoved.addListener(tabId => publishLoginCaptureInvalidation(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => { if (change.url) publishLoginCaptureInvalidation(tabId); });
sessionManager.hooks.onUnlocked(() => popupView.unlock());
sessionManager.hooks.onLocked(() => popupView.lock());
sessionManager.hooks.onUnlocked(() => automaticFillSession.unlocked());
sessionManager.hooks.onLocked(() => automaticFillSession.locked());
sessionManager.hooks.onLocked(() => shareSave.clear());
sessionManager.hooks.onUnlocked(() => shareSave.clear());

// Clear legacy badge text after each committed session transition.
sessionManager.hooks.onUnlocked(() => refreshBadge());
sessionManager.hooks.onUnlocked(() => extensionConnect.sessionUnlocked());
sessionManager.hooks.onLocked(() => extensionConnect.sessionChanged());
sessionManager.hooks.onLocked(() => refreshBadge());
sessionManager.hooks.onUnlocked(() => sharedUnlockCompletionNotice.clear());
sessionManager.hooks.onLocked(() => sharedUnlockCompletionNotice.clear());
sessionManager.hooks.onUnlocked(() => publishSurfaceState(sessionChanged("unlocked")));
sessionManager.hooks.onLocked(() => {
  void sessionManager.getStatus()
    .then((status) => publishSurfaceState(sessionChanged(status)))
    .catch(() => undefined);
});
sessionManager.hooks.onUnlocked(() => sessionLiveness.setEnabled(true));
sessionManager.hooks.onUnlocked(() => vaultRealtime.start());
sessionManager.hooks.onUnlocked(() => void inboxAttention.unlocked());
sessionManager.hooks.onLocked(() => inboxAttention.locked());
sessionManager.hooks.onUnlocked(() => void ensureActiveTabSessionLiveness());
// A toolbar unlock can restore activeTab access lost during extension reload.
sessionManager.hooks.onUnlocked(() => void restoreContentScripts(true).catch(() => undefined));
sessionManager.hooks.onLocked(() => sessionLiveness.setEnabled(false));
sessionManager.hooks.onLocked(() => {
  vaultData.setRealtimeConnected(false);
  vaultRealtime.stop();
  vaultInvalidations.clear();
});
sessionManager.hooks.onLocked(() => oneClickRuns.clear());

// Sync the vault metadata cache on unlock (plan §6 trigger). Metadata + wrapped
// keys are non-secret; this refetch never decrypts.
sessionManager.hooks.onUnlocked(() => {
  runServerOperation(
    () => vaultData.repair().then(() => publishSurfaceState(vaultChanged())),
    "vault refresh on unlock failed",
  );
  runServerOperation(syncEntryUsage, "entry usage sync on unlock failed");
  runServerOperation(syncLoginAddresses, "login address sync on unlock failed");
});
// On a full sign-out (not a plain lock), drop the cached metadata + wrapped keys.
sessionManager.hooks.onLocked(({ userId }) => {
  void sessionManager.getStatus().then(async (status) => {
    if (status === "signed-out") await vaultData.clearProfile(userId);
  }).catch(() => logger.warn("vault cache clear on logout failed"));
});

// Restore durable token/material state. Keys never survive a worker restart;
// an authenticated session therefore comes back locked, never unlocked.
void initializeServerConfig().then(() => {
  runServerOperation(async () => {
    const status = await sessionManager.initialize();
    logger.debug("session initialized", { status });
    await applyBadge(chrome.action, status);
  }, "session init failed");
});

// Only the active connection approved in an extension-owned surface admits a Web origin.
// Each platform adapter independently verifies the current browser document.
const sharedUnlockBrowser = __PALLADIN_TARGET__ === "chromium"
    ? startChromiumSharedUnlockBrowser(() => serverConfig.sharedUnlockEnvironments, () => serverConfig.apiUrl, initializeServerConfig, coordinateSharedUnlockBrowser)
    : __PALLADIN_TARGET__ === "firefox"
      ? startFirefoxSharedUnlockBrowser(() => serverConfig.sharedUnlockEnvironments, () => serverConfig.apiUrl, initializeServerConfig, coordinateSharedUnlockBrowser)
      : __PALLADIN_TARGET__ === "safari"
        ? startSafariSharedUnlockBrowser(() => serverConfig.sharedUnlockEnvironments, () => serverConfig.apiUrl, initializeServerConfig, coordinateSharedUnlockBrowser)
        : null;

// Extension connect v1 is Chromium-only. Registered synchronously so a panel Port
// that wakes the worker is not lost while the crypto core and configuration load.
if (__PALLADIN_TARGET__ === "chromium") chrome.runtime.onConnectExternal.addListener(port => extensionConnect.connectExternal(port));

// Agent Inject is independent of popup lock, account, and profile state. Chrome
// authorizes the official extension through the exact Native Messaging origin.
startNativeAgentBridge();

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === PANEL_CONNECT_UI_PORT) {
    extensionConnect.connectUi(port);
    return;
  }
  if (inlineCaptureReview.connect(port)) return;
  if (port.name === CAPTURE_DOCUMENT_PORT) {
    if (captureDocumentRoutes) captureDocumentRoutes.register(port); else port.disconnect();
    return;
  }
  if (port.name === FIREFOX_LEGACY_FILL_PORT) {
    if (legacyFirefoxDocuments) legacyFirefoxDocuments.register(port); else port.disconnect();
    return;
  }
  if (port.name === SHARED_UNLOCK_NOTICE_PORT) {
    sharedUnlockCompletionNotice.register(port, chrome.runtime.id, chrome.runtime.getURL(''));
    return;
  }
  if (port.name !== CONTENT_PORT && port.name !== SESSION_LIVENESS_PORT) return;

  sessionLiveness.register(
    port,
    async () => await sessionManager.getStatus() === "unlocked",
  );
  if (port.name === SESSION_LIVENESS_PORT) {
    port.onMessage.addListener((raw) => {
      if (isSessionLivenessPing(raw)) return;
    });
    return;
  }
  const unregisterDocument = registerTopFrameDocument(port, chrome.runtime.id,
    () => publishLoginCaptureInvalidation(port.sender!.tab!.id!));
  const unregisterCapture = secretCaptureFrames.register(port.sender, chrome.runtime.id);
  if (unregisterCapture) port.onDisconnect.addListener(() => {
    const candidateIds = secretCaptureCoordinator.disconnected(port.sender!.tab!.id!, port.sender!.documentId!);
    if (port.sender!.frameId === 0) { if (totpCaptureCoordinator.clearDocument(port.sender!.tab!.id!, port.sender!.documentId!)) publishTotpInvalidation(); }
    unregisterCapture();
    publishSecretCaptureInvalidation(candidateIds);
  });
  if (unregisterDocument !== null) {
    shareSave.clearReplacedDocument(port.sender!.tab!.id!, port.sender!.documentId!);
    port.onDisconnect.addListener(() => {
      captureCoordinator.clearDocument(port.sender!.tab!.id!, port.sender!.documentId!);
      credentialCaptureCoordinator.documentDisconnected(port.sender!.tab!.id!, port.sender!.documentId!);
      shareSave.clearDocument(port.sender!.tab!.id!, port.sender!.documentId!);
      unregisterDocument();
    });
    if (typeof port.sender?.url === "string") credentialCaptureCoordinator.documentConnected(
      port.sender.tab!.id!, port.sender.documentId!, port.sender.url,
    );
    // Browser-authored top-frame URL and opener only; no page-provided value.
    if (typeof port.sender?.url === "string" && port.sender.tab?.incognito !== true) federatedSignIn.documentConnected(
      port.sender.tab!.id!, port.sender.url, port.sender.tab!.openerTabId,
    );
  }

  port.onMessage.addListener(deferUntilCryptoCore((raw: unknown) => {
    // This private, value-free ping exists only to prevent Chrome's normal
    // ~30-second MV3 idle shutdown while keys are intentionally unlocked. It
    // never calls touchActivity and never crosses into the page-facing bridge.
    if (isSessionLivenessPing(raw)) return;
    // The Port is isolated from the page, but the content script forwards
    // page-adjacent traffic — validate the shape before acting.
    if (!isBridgeMessage(raw)) return;
    if (raw.type === 'share-save/request') {
      void (async () => {
        await initializeServerConfig();
        const source = shareSource(port.sender!, chrome.runtime.id, browserDocumentIdForTab, serverConfig.activeConnection);
        const status = !source ? 'unavailable' : raw.request.type === 'status'
          ? await shareSave.status(source) : raw.request.type === 'reconcile'
            ? await shareSave.reconcile(source, raw.request.requestId)
            : await shareSave.prepare(source, raw.request.snapshot, raw.request.requestId);
        port.postMessage({ type: 'share-save/response', response: sharePageResponse.parse({ channel: SHARE_SAVE_CHANNEL,
          type: 'response', requestId: raw.request.requestId, status }) });
      })().catch(() => {
        try { port.postMessage({ type: 'share-save/response', response: { channel: SHARE_SAVE_CHANNEL,
          type: 'response', requestId: raw.request.requestId, status: 'unavailable' } }); } catch { /* closed Port */ }
      });
      return;
    }
    if (raw.type === 'share-save/abandon') {
      // A save window that never opened leaves nothing to confirm in; only the preparing document can cancel.
      const source = shareSource(port.sender!, chrome.runtime.id, browserDocumentIdForTab, serverConfig.activeConnection);
      if (source) shareSave.cancel(raw.requestId, { tabId: source.tabId, documentId: source.documentId, url: source.url });
      return;
    }
    if (raw.type === 'share-save/response' || raw.type === 'mcp-handover/response') return;
    if (raw.type === 'mcp-handover/request') {
      void (async () => {
        await initializeServerConfig();
        const isPanel = () => isPanelSender(port.sender, chrome.runtime.id, browserDocumentIdForTab, activePanelUrl());
        // No answer at all: another site must not learn that the extension is installed.
        if (!isPanel()) return;
        const status = await mcpHandover.answer(raw.request).catch(() => 'unavailable' as const);
        if (!isPanel()) return;
        port.postMessage({ type: 'mcp-handover/response', response: { channel: MCP_HANDOVER_CHANNEL, type: 'response', requestId: raw.request.requestId, status } });
        if (status !== 'accepted') return;
        void chrome.runtime.sendMessage({ type: 'mcp-handover/changed' }).catch(() => undefined);
        void chrome.action.openPopup?.().catch(() => undefined);
      })().catch(() => undefined);
      return;
    }
    const reply = routePortMessage(raw);
    if (reply) port.postMessage(reply);
  }));
});

// Content scripts may report only a shape-only, top-frame new-password
// candidate. This listener has a separate sender gate from the popup channel.
// Discovery exposes no session state; authorization still occurs on the native document-bound Port.
chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, respond) => {
  const draft=inlineCaptureReview.readDraft(raw,sender);
  if(!draft)return false;
  void draft.then(respond).catch(()=>respond({draft:null}));
  return true;
}));

chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, respond) => {
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 1 || raw.type !== 'shared-unlock/discover') return false;
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || sender.tab?.incognito !== false || !sender.url) { respond(false); return false; }
  void initializeServerConfig().then(() => {
    const origin = new URL(sender.url!).origin;
    respond(sender.origin === origin && serverConfig.sharedUnlockEnvironments.some(item => item.webOrigin === origin));
  }).catch(() => respond(false));
  return true;
}));

chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (isGeneratorPreviewCommand(raw)) {
    void withServerOperation(() => handleGeneratorPreview(raw, sender)).then(sendResponse,
      () => sendResponse({ status: 'blocked', reason: 'stale-prompt', saveAvailable: false }));
    return true;
  }
  if (isGeneratePasswordCommand(raw)) {
    void withServerOperation(() => handleGeneratePassword(raw, sender)).then(sendResponse,
      () => sendResponse({ status: 'blocked', reason: 'stale-prompt', saveAvailable: false }));
    return true;
  }
  if (!isCaptureDetectedMessage(raw)) return false;
  void handleCaptureContentRuntimeMessage(raw, sender, chrome.runtime.id).then(sendResponse, () => sendResponse({accepted:false}));
  return true;
}));

chrome.tabs.onRemoved.addListener((tabId) => { captureCoordinator.clearTab(tabId); inlineAutofillRecency.clearTab(tabId); credentialCaptureCoordinator.clearTab(tabId); if (totpCaptureCoordinator.clearTab(tabId)) publishTotpInvalidation(); clearTotpObservation(tabId); });
chrome.tabs.onRemoved.addListener((tabId) => federatedSignIn.tabRemoved(tabId));
chrome.tabs.onRemoved.addListener((tabId) => oneClickRuns.clearTab(tabId));

chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (!isFederatedSignInCommand(raw)) return false;
  void (async () => {
  const source = await federatedSignInSource(raw, sender);
  if (source === null || sender.tab?.incognito === true) { sendResponse({ status: "stale" }); return; }
  if (raw.type === "unlock") {
    if (sender.tab?.windowId === undefined) { sendResponse({ status: "unavailable" }); return; }
    void openCapturePopup(sender.tab.windowId)
      .then((opened) => sendResponse({ status: opened ? "accepted" : "unavailable" }))
      .catch(() => sendResponse({ status: "unavailable" }));
    return;
  }
    await initializeServerConfig();
    const lease = serverOperations.tryAcquire();
    if (lease === null) { sendResponse({ status: "unavailable" }); return; }
    try {
      let result = await federatedSignIn.dispatch(raw, source);
      if (result.status === 'prompt' && result.prompt?.notice) {
        const notice = await resolveCaptureNoticeIcon(result.prompt.notice, url => credentialWriter.captureIcon(url), icon => loadInlineIcon(serverConfig.apiUrl, icon));
        if (!await currentCaptureDocument({ ...source, frameId: 0, ...(source.browserDocumentId ? { topDocumentId: source.browserDocumentId } : source.legacyRouteId ? { legacyTopRouteId: source.legacyRouteId } : {}) }) || !sessionManager.getKeys()) { sendResponse({status:'stale'}); return; }
        result = { ...result, prompt: { ...result.prompt, notice } };
      }
      sendResponse(result);
      if (result.status === 'prompt' && result.prompt?.state === 'ready') {
        void chrome.runtime.sendMessage({ type: 'login-capture/available', tabId: source.tabId }).catch(() => undefined);
      }
      if (result.status === "saved") publishSurfaceState(vaultChanged());
    } catch { sendResponse({ status: "unavailable" }); }
    finally { lease.release(); }
  })();
  return true;
}));

chrome.tabs.onRemoved.addListener((tabId) => { publishSecretCaptureInvalidation(secretCaptureCoordinator.removedTab(tabId)); secretCaptureFrames.clearTab(tabId); });
chrome.tabs.onUpdated.addListener((tabId, change) => {
  // Loading also describes unrelated child-frame navigation; document Ports bind teardown.
  if (!change.url) return;
  inlineAutofillRecency.navigation(tabId, change.url);
  if (totpCaptureCoordinator.clearTab(tabId)) publishTotpInvalidation(); clearTotpObservation(tabId);
  publishSecretCaptureInvalidation(secretCaptureCoordinator.clearTab(tabId));
});
chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (!isTotpContentCommand(raw)) return false;
  if (raw.type === 'open') {
    void (async () => {
      const source = await resolveCaptureSource(sender, raw.documentId);
      if (!source || source.frameId !== 0 || sender.tab?.windowId === undefined) return { status: 'stale' };
      const opened = await openCapturePopup(sender.tab!.windowId);
      return { status: opened ? 'accepted' : 'error' };
    })().then(sendResponse, () => sendResponse({status:'error'}));
    return true;
  }
  const expectedGeneration = totpSessionGeneration();
  void withServerOperation(async () => {
    const result = await handleTotpContent(raw, sender, expectedGeneration);
    if (result.status === 'accepted' && 'notice' in result) {
      result.notice = await resolveCaptureNoticeIcon(result.notice, url => credentialWriter.captureIcon(url), icon => loadInlineIcon(serverConfig.apiUrl, icon));
      const source = await resolveCaptureSource(sender, raw.documentId);
      if (totpSessionGeneration() !== expectedGeneration || !source || !sessionManager.getKeys() || !await currentSecretCaptureDocument(source)) return { status: 'stale' as const };
    }
    return result;
  }).then(result => {
    sendResponse(result);
    if (result.status === 'accepted') void chrome.runtime.sendMessage({ type: 'totp-capture/available' }).catch(() => undefined);
  }).catch(() => sendResponse({ status: 'error' }));
  return true;
}));
chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (!isSecretCaptureContentCommand(raw)) return false;
  if (raw.type === 'open') {
    void (async () => {
      const source = await resolveCaptureSource(sender, raw.documentId);
      if (!source || sender.tab?.windowId === undefined) return { status: 'stale' };
      const opened = await openCapturePopup(sender.tab!.windowId);
      return { status: opened ? 'accepted' : 'error' };
    })().then(sendResponse, () => sendResponse({status:'error'}));
    return true;
  }
  void withServerOperation(async () => {
    const result = await handleSecretCaptureContent(raw, sender);
    if (result.status === 'accepted' && 'notice' in result) {
      result.notice = await resolveCaptureNoticeIcon(result.notice, url => credentialWriter.captureIcon(url), icon => loadInlineIcon(serverConfig.apiUrl, icon));
      const source = await resolveCaptureSource(sender, raw.documentId);
      if (!source || !sessionManager.getKeys() || !await currentSecretCaptureDocument(source)) return { status: 'stale' as const };
    }
    return result;
  }).then(async result => {
    sendResponse(result);
    if (result.status === 'accepted') {
      void chrome.runtime.sendMessage({ type: 'secret-capture/available' }).catch(() => undefined);
      const source = await resolveCaptureSource(sender, raw.documentId);
      if (raw.type === 'observe' && source?.frameId !== 0 && source) {
        void chrome.tabs.sendMessage(source.tabId, { type: 'secret-capture/notice' }, source.topDocumentId ? { documentId: source.topDocumentId } : { frameId: 0 }).catch(() => undefined);
      }
    }
  }).catch(() => sendResponse({ status: 'error' }));
  return true;
}));
chrome.tabs.onRemoved.addListener((tabId) => {
  shareSave.clearTab(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url || change.status === 'loading') shareSave.clearTab(tabId);
  if (change.url) captureCoordinator.clearTab(tabId);
  if (change.status) credentialCaptureCoordinator.navigationUpdated(tabId, change.status);
  if (change.url) credentialCaptureCoordinator.navigation(tabId, change.url);
});

chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (!isCredentialCaptureCommand(raw)) return false;
  void (async () => {
  const source = await credentialCaptureSource(raw, sender);
  if (source === null) { sendResponse({ status: "stale" }); return; }
  if (raw.type === "unlock") {
    if (sender.tab?.windowId === undefined) { sendResponse({ status: "unavailable" }); return; }
    void openCapturePopup(sender.tab.windowId)
      .then((opened) => sendResponse({ status: opened ? "accepted" : "unavailable" }))
      .catch(() => sendResponse({ status: "unavailable" }));
    return;
  }
    const lease = serverOperations.tryAcquire();
    if (lease === null) { sendResponse({ status: "unavailable" }); return; }
    try {
      let result = await credentialCaptureCoordinator.dispatch(raw, source);
      if (result.status === 'prompt' && result.prompt?.notice) {
        const notice = await resolveCaptureNoticeIcon(result.prompt.notice, url => credentialWriter.captureIcon(url), icon => loadInlineIcon(serverConfig.apiUrl, icon));
        if (!await currentCaptureDocument({ ...source, frameId: 0, ...(source.browserDocumentId ? { topDocumentId: source.browserDocumentId } : source.legacyRouteId ? { legacyTopRouteId: source.legacyRouteId } : {}) }) || !sessionManager.getKeys()) { sendResponse({status:'stale'}); return; }
        result = { ...result, prompt: { ...result.prompt, notice } };
      }
      sendResponse(result);
      if (result.status === 'prompt' && result.prompt?.state === 'ready') {
        void chrome.runtime.sendMessage({ type: 'login-capture/available', tabId: source.tabId }).catch(() => undefined);
      }
      if (result.status === "saved") publishSurfaceState(vaultChanged());
    } catch { sendResponse({ status: "unavailable" }); }
    finally { lease.release(); }
  })();
  return true;
}));

// Top-frame isolated content scripts request value-free matching suggestions,
// then may fill one explicitly selected Entry. The browser-authenticated sender
// supplies the exact tab/document binding; page scripts cannot call this API.
const reportFormCompatibility = createFormCompatibilityReporter({
  projectKey: env.posthogKey,
  ingestHost: env.posthogHost,
  extensionVersion: chrome.runtime.getManifest().version,
});

chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (!isOneClickCommand(raw)) return false;
  // Top frame only, with the browser-authenticated document and URL.
  const source = sender.frameId === 0 && sender.tab?.incognito !== true
    ? inlineAutofillSource({ channel: "palladin.inline-autofill.v1", type: "inline/list", documentId: raw.documentId }, sender, chrome.runtime.id) : null;
  if (source === null) { sendResponse({ status: "idle" }); return false; }
  void (async () => {
    await initializeServerConfig();
    const lease = serverOperations.tryAcquire();
    if (lease === null) { sendResponse({ status: "idle" }); return; }
    try { sendResponse(await oneClickRuns.dispatch(raw, source)); }
    catch { sendResponse({ status: "stopped" }); }
    finally { lease.release(); }
  })();
  return true;
}));

chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (!isInlineAutofillCommand(raw)) return false;
  if (raw.type === "inline/submit-unavailable") {
    // Only the browser-authenticated inline frame URL supplies the host.
    const source = inlineAutofillSource(raw, sender, chrome.runtime.id);
    if (source !== null) reportFormCompatibility(source.url, "submit-action-missing");
    return false;
  }
  if (raw.type === "inline/passkey") {
    const source = inlineAutofillSource(raw, sender, chrome.runtime.id);
    if (source === null || sender.frameId !== 0) { sendResponse({ ok: true, kind: "fill", status: "blocked" }); return false; }
    void withServerOperation(() => passkeyRequests.signSuggestion({ tabId: source.id, frameId: 0, browserDocumentId: source.browserDocumentId,
      documentId: source.documentId, url: source.url }, raw.vaultId, raw.entryId))
      .then(signed => sendResponse({ ok: true, kind: "fill", status: signed ? "filled" : "blocked" }),
        () => sendResponse({ ok: true, kind: "fill", status: "unavailable" }));
    return true;
  }
  if (raw.type === "inline/open-palladin") {
    const source = inlineAutofillSource(raw, sender, chrome.runtime.id);
    if (source === null || sender.tab?.windowId === undefined || !chrome.action?.openPopup) {
      sendResponse({ ok: true, kind: "surface", status: "unavailable" });
      return false;
    }
    // Keep the browser-owned popup request in the direct user-gesture handler.
    void chrome.action.openPopup({ windowId: sender.tab.windowId })
      .then(() => sendResponse({ ok: true, kind: "surface", status: "opened" }))
      .catch(() => sendResponse({ ok: true, kind: "surface", status: "unavailable" }));
    return true;
  }
  void (async () => {
    await initializeServerConfig();
    const lease = serverOperations.tryAcquire();
    if (lease === null) {
      sendResponse({ ok: false, code: "unavailable" });
      return;
    }
    try {
      const result = await handleInlineAutofillContentMessage({
        resolveLegacySource: (documentId, sender) => legacyFirefoxDocuments?.resolveSource(documentId, sender) ?? Promise.resolve(null),
        getStatus: () => sessionManager.getStatus(),
        getMetadata: () => vaultData.getMetadata(),
        loadIcon: (icon) => loadInlineIcon(serverConfig.apiUrl, icon),
        recency: inlineAutofillRecency,
        passkeys: (source, frameId) => frameId === 0 ? passkeyRequests.suggestions({ tabId: source.id, frameId,
          browserDocumentId: source.browserDocumentId, documentId: source.documentId, url: source.url }) : [],
        signIn: {
          preferred: (tabId, url, candidates) => federatedSignIn.preferredProviderEntry(tabId, url, candidates),
          filled: (tabId, url, entry, intent) => federatedSignIn.providerFilled(tabId, url, entry, intent),
        },
        fill: async (source, vaultId, entryId, scope, loginTargetId, intent, purpose, assertCurrent) => {
          // This channel includes passive exact-host autofill. A fill request
          // is not trusted own activity and must never renew session deadlines.
          return fillInlineSelectedEntry(
            vaultCommandDeps,
            source,
            vaultId,
            entryId,
            scope,
            loginTargetId,
            intent,
            purpose,
            assertCurrent,
          );
        },
      }, raw, sender, chrome.runtime.id);
      sendResponse(result ?? { ok: false, code: "unavailable" });
    } finally {
      lease.release();
    }
  })();
  return true;
}));

// WebAuthn requests intercepted in a top-level HTTPS document. Only browser-authored sender data
// names the tab, document and origin; the page supplies the request fields WebAuthn gives it.
chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  const parsed = passkeyContentCommand.safeParse(raw);
  if (!parsed.success) return false;
  const command = parsed.data;
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || typeof sender.tab?.id !== 'number') { sendResponse({ status: 'fallback' }); return false; }
  if (command.type === 'unlock') {
    if (sender.tab.windowId === undefined || !chrome.action?.openPopup) { sendResponse({ status: 'unavailable' }); return false; }
    // Keep the browser-owned popup request in the direct user-gesture handler.
    void chrome.action.openPopup({ windowId: sender.tab.windowId })
      .then(() => sendResponse({ status: 'opened' }), () => sendResponse({ status: 'unavailable' }));
    return true;
  }
  void (async () => {
    await initializeServerConfig();
    const source = await resolveCaptureSource(sender, command.documentId);
    if (!source?.browserDocumentId || source.frameId !== 0) return command.type === 'sign' ? { status: 'failed' } : { status: 'fallback' };
    if (command.type === 'end') return passkeyRequests.end(source, command.requestId);
    if (command.type === 'sign') return withServerOperation(() => passkeyRequests.sign(source, command.requestId, command.vaultId, command.entryId));
    // The save review frame is not offered in private windows.
    if (command.request.kind === 'create' && sender.tab?.incognito) return { status: 'fallback' };
    return withServerOperation(() => passkeyRequests.begin(source, command.requestId, command.request));
  })().then(sendResponse, () => sendResponse(command.type === 'sign' ? { status: 'failed' } : { status: 'fallback' }));
  return true;
}));

// Popup ↔ worker command channel. Session commands (login / unlock / lock /
// logout / settings) are tried first; anything they don't recognise is offered
// to capture and then the vault command surface.
chrome.runtime.onMessage.addListener(runtimeMessageAfterCryptoCore((raw, sender, sendResponse) => {
  if (!isTrustedExtensionPage(sender, chrome.runtime.id, chrome.runtime.getURL(""))) return false;
  if (isNativeLoginCaptureCommand(raw, isManualEntrySaveInput)) {
    void withServerOperation(async () => await dispatchNativeLoginCapture(raw, sender, chrome.runtime.id, chrome.runtime.getURL('')) ?? { status: 'unavailable' as const }).then(result => {
      sendResponse(result);
      if (result.status === 'saved') publishSurfaceState(vaultChanged());
    }).catch(() => sendResponse({ status: 'unavailable' }));
    return true;
  }
  if (isTotpPopupCommand(raw)) {
    void withServerOperation(() => handleTotpPopup(raw)).then(result => {
      sendResponse(result); if (result.status === 'saved') publishSurfaceState(vaultChanged());
    }).catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  if (isSharedUnlockLinkSettingsCommand(raw)) {
    const lease = serverOperations.tryAcquire();
    if (lease === null) { sendResponse({ ok: false, code: 'unavailable' }); return false; }
    void handleSharedUnlockLinkSettings(raw)
      .then(sendResponse, () => sendResponse({ ok: false, code: 'unavailable' }))
      .finally(() => lease.release());
    return true;
  }
  if (isSharedUnlockSettingsCommand(raw)) {
    const lease = serverOperations.tryAcquire();
    if (lease === null) { sendResponse({ ok: false, code: 'unavailable', locallyPaused: false }); return false; }
    void handleSharedUnlockSettings(raw)
      .then(sendResponse, () => sendResponse({ ok: false, code: 'unavailable', locallyPaused: false }))
      .finally(() => lease.release());
    return true;
  }
  void (async () => {
    await initializeServerConfig();
    if (isConnectionCommand(raw)) {
      const mutation = raw.type !== 'config/connections/get';
      const resume = mutation ? sharedUnlockBrowser?.suspend() : undefined;
      const execute = () => handleConnectionCommand(serverConfig, raw,
        origins => chrome.permissions.contains({ origins }), async () => {
          await sessionManager.logout();
          await vaultData.clearAllCache();
        }, enabled => saveConnectionSharingPreference(enabled, handleSharedUnlockSettings, () => sessionManager.getStatus()),
        origins => chrome.permissions.remove({ origins }));
      try {
        sendResponse(mutation ? await serverOperations.mutate(execute) : await execute());
      } catch { sendResponse({ ok: false, code: 'unavailable' }); }
      finally { resume?.(); }
      return;
    }
    if (isServerConfigCommand(raw)) {
      const execute = () => handleServerConfigRuntimeMessage({
        getApiUrl: () => serverConfig.apiUrl,
        hasAccess: async (apiUrl) => {
          const origin = serverPermissionOrigin(apiUrl);
          return origin !== null && chrome.permissions.contains({ origins: [origin] });
        },
        beforeChange: async () => {
          await sessionManager.logout();
          await vaultData.clearAllCache();
        },
        save: (apiUrl) => serverConfig.save(apiUrl),
        afterChange: (previousApiUrl, nextApiUrl) =>
          removeUnusedServerPermission(previousApiUrl, nextApiUrl),
        afterFailedChange: (attemptedApiUrl, activeApiUrl) =>
          removeUnusedServerPermission(attemptedApiUrl, activeApiUrl),
      }, raw);
      const resumeSharedUnlock = raw.type === "config/server/set" ? sharedUnlockBrowser?.suspend() : undefined;
      try {
        const result = raw.type === "config/server/set"
          ? await serverOperations.mutate(() => execute())
          : await execute();
        sendResponse(result);
      } catch {
        sendResponse({ ok: false, code: "unavailable" });
      } finally {
        resumeSharedUnlock?.();
      }
      return;
    }

    const lease = serverOperations.tryAcquire();
    if (lease === null) {
      const unavailable = unavailableDuringServerChange(raw);
      if (unavailable !== null) sendResponse(unavailable);
      return;
    }
    try {
      const viewResult = popupView.handle(raw);
      if (viewResult !== undefined) {
        sendResponse(viewResult);
        return;
      }
      if (isSurfaceActivity(raw)) {
        await sessionManager.touchActivity(raw.observedAt);
        sendResponse({ ok: true });
        return;
      }
      if (isCaptureSettingsCommand(raw)) {
        sendResponse(await handleCaptureSettings(raw));
        return;
      }
      if (isInboxSeenMessage(raw)) {
        inboxAttention.seen();
        sendResponse({ ok: true });
        return;
      }
      const workspaceResult = await workspaceService.handle(raw);
      if (workspaceResult !== null) {
        sendResponse(workspaceResult);
        if (workspaceResult.ok && typeof raw === 'object' && raw !== null && 'type' in raw
          && ['workspace/approve-grant', 'workspace/deny', 'workspace/revoke-grant'].includes(String(raw.type))) publishWorkspaceChanged();
        return;
      }
      const removesAccount = typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'session/removeAccount';
      const sessionResult = removesAccount
        ? await forgetUsageAfter(() => handleRuntimeMessage(sessionManager, raw), forgetLoginAddressReports)
        : await handleRuntimeMessage(sessionManager, raw);
      if (sessionResult !== null) {
        sendResponse(sessionResult);
        return;
      }
      const secretResult = dispatchSecretCapturePopup(raw, sender, chrome.runtime.id, chrome.runtime.getURL(''), handleSecretCapturePopup);
      if (secretResult !== null) {
        const result = await secretResult; sendResponse(result);
        if (result.status === 'saved') publishSurfaceState(vaultChanged());
        return;
      }
      const captureResult = handleCapturePopupRuntimeMessage(raw);
      if (captureResult !== null) {
        sendResponse(await captureResult);
        return;
      }
      const vaultResult = await handleVaultRuntimeMessage({ ...vaultCommandDeps, inlineRecency: inlineAutofillRecency }, raw);
      if (vaultResult !== null) {
        sendResponse(vaultResult);
        if (vaultResult.ok && "entryDeleted" in vaultResult) publishSurfaceState(vaultChanged());
        if (
          raw !== null
          && typeof raw === "object"
          && (raw as { readonly type?: unknown }).type === "vault/entry-save"
          && vaultResult.ok
          && "entrySave" in vaultResult
          && vaultResult.entrySave.status === "saved"
        ) publishSurfaceState(vaultChanged());
      }
    } finally {
      lease.release();
    }
  })();
  // Returning true keeps the message channel open for the async response.
  return true;
}));

async function removeUnusedServerPermission(
  candidateApiUrl: string,
  activeApiUrl: string,
): Promise<void> {
  const candidateOrigin = serverPermissionOrigin(candidateApiUrl);
  const activeOrigin = serverPermissionOrigin(activeApiUrl);
  if (
    candidateOrigin === null
    || candidateOrigin === activeOrigin
    || isRequiredServerOrigin(candidateOrigin)
  ) return;
  await chrome.permissions.remove({ origins: [candidateOrigin] }).catch(() => false);
}

void initCryptoCore().catch(() => logger.warn("crypto-core-unavailable"));

void chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

// Chrome applies a downloaded update when the worker is idle; the popup may apply it now.
chrome.runtime.onUpdateAvailable?.addListener((details) => {
  void chrome.storage.session.set({ [UPDATE_READY_KEY]: details.version }).catch(() => undefined);
});
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'update') void restoreContentScripts().catch(() => undefined);
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: SYNC_PERIOD_MINUTES });
  void openOnboardingAfterInstall(details).catch(() => undefined);
});

chrome.alarms.onAlarm.addListener(deferUntilCryptoCore((alarm) => {
  handleNativeAgentAlarm(alarm.name);
  // Idle auto-lock: the manager wipes keys when this fires.
  sessionAutoLock.dispatch(alarm.name);
  // Clipboard hygiene: wipe a copied secret once its TTL elapses.
  void clipboardGuard.handleAlarm(alarm.name);
  if (alarm.name !== SYNC_ALARM) return;
  // Periodic delta-sync trigger (plan §6): refresh the metadata cache.
  void initializeServerConfig().then(() => {
    runServerOperation(
      async () => {
        // A locked worker cannot open MemberIndex and does not need background
        // network traffic. Unlock performs an authoritative refresh itself.
        if (await sessionManager.getStatus() !== "unlocked") return;
        await vaultData.refresh();
      },
      "vault refresh on alarm failed",
    );
    runServerOperation(syncEntryUsage, "entry usage sync on alarm failed");
    runServerOperation(syncLoginAddresses, "login address sync on alarm failed");
  });
}));
