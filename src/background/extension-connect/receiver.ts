import {
  ExtensionConnectError,
  parseExtensionConnectMessage,
  wipe,
  type ExtensionConnectRecipient,
} from "@palladin/crypto";

import {
  isPanelConnectUiCommand,
  type PanelConnectUiCommand,
  type PanelConnectUiEvent,
  type PanelConnectView,
} from "../../shared/messaging/panel-connect";
import type { ExtensionConnectInstaller } from "../session/session-manager";
import type { SessionStatus } from "../session/types";
import { EXTENSION_CONNECT_PORT, isTopFrameWebSender, PanelRoute, type ExtensionConnectBrowser } from "./route";

/** The active connection (extension-owned Settings) or the packaged build pair; never a message value. */
export interface PanelAuthority {
  readonly apiUrl: string;
  readonly apiOrigin: string;
  readonly webOrigin: string;
}

export interface ExtensionConnectSession {
  status(): Promise<SessionStatus>;
  userId(): Promise<string | null>;
  begin(apiUrl: string, assertRouteCurrent: () => void): Promise<ExtensionConnectInstaller>;
  removeAccount(): Promise<void>;
}

/** Value-free durable markers; no key, token or e-mail. */
export interface ExtensionConnectMarkers {
  tutorialCompleted(): Promise<boolean>;
  completeTutorial(): Promise<void>;
  declinedAccountId(): Promise<string | null>;
  decline(accountId: string): Promise<void>;
  clearDeclined(): Promise<void>;
}

export interface ExtensionConnectDeps {
  readonly browser: ExtensionConnectBrowser;
  readonly session: ExtensionConnectSession;
  readonly markers: ExtensionConnectMarkers;
  /** Exact URL of the onboarding page, the only UI allowed on the private channel. */
  readonly onboardingUrl: string;
  initialize(): Promise<unknown>;
  panel(): PanelAuthority | null;
  createRecipient(): Promise<ExtensionConnectRecipient>;
  now?(): number;
}

export const MAX_PANEL_ROUTES = 8;
export const HELLO_TIMEOUT_MS = 5_000;
export const OFFER_TIMEOUT_MS = 30_000;
/** Shows "connecting" briefly after the tutorial while an already open panel finds the extension. */
export const CONNECT_GRACE_MS = 3_000;

interface RouteState {
  readonly port: chrome.runtime.Port;
  route: PanelRoute | null;
  stage: "hello" | "parked" | "requested" | "closed";
  hintAccountId: string | null;
  queue: Promise<void>;
  helloTimer: ReturnType<typeof setTimeout> | null;
}

interface Attempt {
  readonly state: RouteState;
  installer: ExtensionConnectInstaller | null;
  recipient: ExtensionConnectRecipient | null;
  offerTimer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
}

type AttemptOutcome = "connected" | "cancelled" | "failed";

/**
 * Extension connect v1 receiver (palladin-protocol `contracts/extension-connect/v1`).
 * The panel opens the Port; this worker sends material requests only to a
 * browser-verified top document at the configured panel origin, one at a time.
 */
export class ExtensionConnectReceiver {
  private readonly routes = new Set<RouteState>();
  private readonly ui = new Set<chrome.runtime.Port>();
  private attempt: Attempt | null = null;
  private failed = false;
  private installing = false;
  private connected: { readonly accountId: string; readonly email: string } | null = null;
  private graceUntil = 0;
  private publishing: Promise<void> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: ExtensionConnectDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  /** Register synchronously from `onConnectExternal`; configuration loads afterwards. */
  connectExternal(port: chrome.runtime.Port): void {
    if (port.name !== EXTENSION_CONNECT_PORT) return;
    if (!isTopFrameWebSender(port) || this.routes.size >= MAX_PANEL_ROUTES) {
      try { port.disconnect(); } catch { /* gone */ }
      return;
    }
    const state: RouteState = { port, route: null, stage: "hello", hintAccountId: null, queue: Promise.resolve(), helloTimer: null };
    this.routes.add(state);
    state.helloTimer = setTimeout(() => this.closeRoute(state), HELLO_TIMEOUT_MS);
    port.onMessage.addListener((raw: unknown) => {
      state.queue = state.queue.then(() => this.receive(state, raw)).catch(() => this.closeRoute(state));
    });
    port.onDisconnect.addListener(() => this.closeRoute(state));
  }

  /** Register synchronously from `onConnect`. */
  connectUi(port: chrome.runtime.Port): void {
    const sender = port.sender;
    if (sender?.id !== this.deps.browser.extensionId || sender.frameId !== 0
      || sender.url?.split(/[?#]/, 1)[0] !== this.deps.onboardingUrl) {
      try { port.disconnect(); } catch { /* gone */ }
      return;
    }
    this.ui.add(port);
    port.onDisconnect.addListener(() => this.ui.delete(port));
    port.onMessage.addListener((raw: unknown) => {
      if (!isPanelConnectUiCommand(raw)) { this.ui.delete(port); port.disconnect(); return; }
      void this.command(port, raw.type).catch(() => this.publish());
    });
    this.publish();
  }

  /** A manual sign-in or unlock lifts the "Not my account" skip. */
  sessionUnlocked(): void {
    if (this.installing) return;
    this.connected = null;
    void this.deps.markers.clearDeclined().catch(() => undefined);
    this.publish();
  }

  sessionChanged(): void {
    this.publish();
  }

  private async receive(state: RouteState, raw: unknown): Promise<void> {
    await this.deps.initialize();
    if (state.stage === "hello") {
      this.clearHelloTimer(state);
      const panel = this.deps.panel();
      const route = panel ? PanelRoute.accept(state.port, panel.webOrigin, this.deps.browser) : null;
      if (!panel || !route) throw new Error("Extension connect sender rejected");
      state.route = route;
      parseExtensionConnectMessage("hello", raw);
      const hello = raw as { readonly apiOrigin: string; readonly accountId: string };
      await route.verifyCurrent();
      if (hello.apiOrigin !== panel.apiOrigin) { this.unavailable(state); return; }
      state.hintAccountId = hello.accountId;
      state.stage = "parked";
      await this.evaluate(state);
      return;
    }
    const attempt = this.attempt;
    if (state.stage === "requested" && attempt?.state === state && (raw as { type?: unknown } | null)?.type === "offer") {
      await this.receiveOffer(attempt, raw);
      return;
    }
    throw new Error("Unexpected extension connect message");
  }

  private async evaluate(state: RouteState): Promise<void> {
    if (state.stage !== "parked") return;
    const declined = await this.deps.markers.declinedAccountId();
    const status = await this.deps.session.status();
    if (state.stage !== "parked") return;
    if ((declined !== null && declined === state.hintAccountId) || this.connected || status !== "signed-out") {
      this.unavailable(state);
      return;
    }
    const ready = await this.deps.markers.tutorialCompleted();
    // Not ready, failed (until "Try again") or another Port's request outstanding: stay silent.
    if (!ready || this.failed || this.attempt || state.stage !== "parked") return;
    await this.start(state);
  }

  private async start(state: RouteState): Promise<void> {
    const attempt: Attempt = { state, installer: null, recipient: null, offerTimer: null, settled: false };
    this.attempt = attempt;
    this.publish();
    try {
      const panel = this.deps.panel();
      const route = state.route!;
      if (!panel) throw new Error("Extension connect configuration changed");
      attempt.installer = await this.deps.session.begin(panel.apiUrl, () => route.assertOpen());
      this.assertAttempt(attempt);
      attempt.recipient = await this.deps.createRecipient();
      this.assertAttempt(attempt);
      await route.verifyCurrent();
      attempt.installer.assertCurrent();
      this.assertAttempt(attempt);
      state.stage = "requested";
      route.post(attempt.recipient.request);
      attempt.offerTimer = setTimeout(() => this.endAttempt(attempt, "cancelled"), OFFER_TIMEOUT_MS);
    } catch {
      // Either may have arrived after the attempt was already settled.
      attempt.installer?.cancel();
      attempt.recipient?.dispose();
      this.endAttempt(attempt, "cancelled");
    }
  }

  private async receiveOffer(attempt: Attempt, offer: unknown): Promise<void> {
    if (attempt.offerTimer !== null) clearTimeout(attempt.offerTimer);
    attempt.offerTimer = null;
    const route = attempt.state.route!;
    const recipient = attempt.recipient!;
    const installer = attempt.installer!;
    attempt.recipient = null;
    let outcome: AttemptOutcome = "failed";
    try {
      const panel = this.deps.panel();
      if (!panel) throw new Error("Extension connect configuration changed");
      await route.verifyCurrent();
      const declinedAccountId = await this.deps.markers.declinedAccountId();
      this.assertAttempt(attempt);
      installer.assertCurrent();
      const opened = await recipient.open(offer, {
        apiOrigin: panel.apiOrigin, webOrigin: panel.webOrigin, senderOrigin: route.senderOrigin,
        extensionId: this.deps.browser.extensionId, declinedAccountId,
      });
      try {
        await route.verifyCurrent();
        this.assertAttempt(attempt);
        installer.assertCurrent();
      } catch (error) {
        opened.masterKey.free();
        wipe(opened.accountSecret);
        throw error;
      }
      this.installing = true;
      try {
        this.connected = await installer.complete(opened);
      } finally {
        this.installing = false;
      }
      outcome = "connected";
      // A lost ack never undoes the installed session.
      try { route.post({ type: "ack", connectNonce: opened.context.connectNonce }); } catch { /* closed */ }
    } catch (error) {
      if ((error instanceof ExtensionConnectError && (error.code === "declined-account" || error.code === "cancelled"))
        || route.isClosed || installer.signal.aborted) outcome = "cancelled";
    } finally {
      recipient.dispose();
      this.endAttempt(attempt, outcome);
    }
  }

  private assertAttempt(attempt: Attempt): void {
    if (attempt.settled || this.attempt !== attempt || attempt.state.stage === "closed") {
      throw new ExtensionConnectError("cancelled");
    }
    attempt.state.route?.assertOpen();
  }

  private endAttempt(attempt: Attempt, outcome: AttemptOutcome): void {
    if (attempt.settled) return;
    attempt.settled = true;
    if (attempt.offerTimer !== null) clearTimeout(attempt.offerTimer);
    attempt.recipient?.dispose();
    attempt.recipient = null;
    if (outcome !== "connected") attempt.installer?.cancel();
    if (this.attempt === attempt) this.attempt = null;
    if (outcome === "connected") {
      this.closeRoute(attempt.state);
      for (const other of [...this.routes]) this.unavailable(other);
    } else if (outcome === "failed") {
      // Without "unavailable" the panel reconnects with backoff; that Port waits for "Try again".
      this.failed = true;
      this.closeRoute(attempt.state);
    } else {
      this.unavailable(attempt.state);
    }
    this.publish();
    if (outcome !== "connected") this.dispatchParked();
  }

  private dispatchParked(): void {
    for (const state of this.routes) {
      if (state.stage === "parked") state.queue = state.queue.then(() => this.evaluate(state)).catch(() => this.closeRoute(state));
    }
  }

  private unavailable(state: RouteState): void {
    if (state.stage === "closed") return;
    try { state.port.postMessage({ type: "unavailable" }); } catch { /* closed */ }
    this.closeRoute(state);
  }

  private closeRoute(state: RouteState): void {
    if (state.stage === "closed") return;
    state.stage = "closed";
    this.clearHelloTimer(state);
    this.routes.delete(state);
    if (state.route) state.route.close();
    else { try { state.port.disconnect(); } catch { /* gone */ } }
    if (this.attempt?.state === state) this.endAttempt(this.attempt, "cancelled");
  }

  private clearHelloTimer(state: RouteState): void {
    if (state.helloTimer !== null) clearTimeout(state.helloTimer);
    state.helloTimer = null;
  }

  private async command(port: chrome.runtime.Port, type: PanelConnectUiCommand["type"]): Promise<void> {
    await this.deps.initialize();
    if (type === "disconnect") {
      const ok = await this.disconnect();
      this.post(port, { type: "disconnected", ok });
      this.publish();
      return;
    }
    if (type === "start") await this.deps.markers.completeTutorial();
    else this.failed = false;
    this.graceUntil = this.now() + CONNECT_GRACE_MS;
    setTimeout(() => this.publish(), CONNECT_GRACE_MS + 50);
    this.publish();
    this.dispatchParked();
  }

  /** "Not my account": only for the session this receiver installed. */
  private async disconnect(): Promise<boolean> {
    const connected = this.connected;
    if (!connected || await this.deps.session.userId() !== connected.accountId) return false;
    await this.deps.markers.decline(connected.accountId);
    this.connected = null;
    await this.deps.session.removeAccount();
    return true;
  }

  private async view(): Promise<PanelConnectView> {
    await this.deps.initialize();
    const connected = this.connected;
    if (connected) {
      if (await this.deps.session.userId() === connected.accountId) return { phase: "connected", email: connected.email };
      if (this.connected === connected) this.connected = null;
    }
    if (await this.deps.session.status() !== "signed-out") return { phase: "idle" };
    if (this.attempt) return { phase: "connecting" };
    if (this.failed) return { phase: "failed" };
    return this.now() < this.graceUntil ? { phase: "connecting" } : { phase: "unavailable" };
  }

  private publish(): void {
    if (!this.ui.size) return;
    this.publishing = this.publishing.then(async () => {
      const view = await this.view();
      for (const port of [...this.ui]) this.post(port, { type: "state", view });
    }).catch(() => undefined);
  }

  private post(port: chrome.runtime.Port, event: PanelConnectUiEvent): void {
    try { port.postMessage(event); } catch { this.ui.delete(port); }
  }
}
