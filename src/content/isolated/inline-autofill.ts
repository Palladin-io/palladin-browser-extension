import type { SessionStatus } from '../../background/session/types';
import { clearAutomaticFillProvenance, discardAutomaticFillProvenance } from './automatic-fill-provenance';
import en from "../../popup/locales/en.json";
import pl from "../../popup/locales/pl.json";
import palladinIconUrl from "../../../icons/icon-32.png?inline";
import brandGrainUrl from "../../popup/assets/brand-grain.svg?inline";
import { createClosedSurface } from "./closed-surface";
import { BANK_GLYPH, PASSKEY_GLYPH } from "./capture-notice-chrome";
import {
  DEFAULT_UI_PREFERENCES,
  UI_PREFERENCES_STORAGE_KEY,
  parseUiPreferences,
  resolveUiLocale,
  type ThemePreference,
  type UiLocale,
} from "@shared/config/ui-preferences";
import {
  INLINE_AUTOFILL_CHANNEL,
  isInlineAutofillResult,
  type FillRequestMessage,
  type FillOutcome,
  type InlineAutofillCommand,
  type InlineAutofillSuggestion,
} from "@shared/messaging";
import { bindTotpTarget, discoverTotpTargets, fillTotp, isCurrentTotpTarget, type TotpBinding } from './totp-target';
import { matchesTab } from '@shared/security/domain';
import { discoverIbanFields, isIbanField } from './iban-target';
import { composedForm, queryOpenElements } from "./open-dom";
import { trailingLauncherLeft } from "./launcher-position";
import { extensionBuildTarget, type ExtensionBuildTarget } from "@shared/config/build-target";
import {
  performBoundFill,
  setFieldValue,
  discardLoginTargetFill,
  isCurrentLoginTarget,
  isFillable,
  loginTargetFor,
  submitFilledLoginTarget,
  type LoginTarget,
} from "./fill";

type Send = (command: InlineAutofillCommand) => Promise<unknown>;

export function inlineAutofillFrameAllowed(doc: Document, target: ExtensionBuildTarget = extensionBuildTarget): boolean {
  const view = doc.defaultView;
  if (view === null) return false;
  if (view.top === view) return true;
  // Firefox's supported legacy Port authenticates only the top document.
  if (target === 'firefox') return false;
  try {
    return view.location.protocol === 'https:'
      && view.location.hostname === 'idmsa.apple.com'
      && (view.top?.location.origin === view.location.origin
        || appleAccountParent(doc.referrer, view.location.pathname));
  } catch {
    return view.location.protocol === 'https:'
      && view.location.hostname === 'idmsa.apple.com'
      && appleAccountParent(doc.referrer, view.location.pathname);
  }
}

function appleAccountParent(referrer: string, childPath: string): boolean {
  try {
    const parent = new URL(referrer);
    // The browser-provided referrer permits mounting the UI. The worker still
    // authorizes the browser-authored top tab URL before releasing any value.
    return parent.origin === 'https://account.apple.com'
      && childPath === '/appleauth/auth/authorize/signin';
  } catch {
    return false;
  }
}

export function startInlineAutofillIfAllowed(
  doc: Document,
  documentId: string,
  send?: Send,
): ReturnType<typeof startInlineAutofill> | null {
  if (!inlineAutofillFrameAllowed(doc)) return null;
  return send === undefined ? startInlineAutofill(doc, documentId) : startInlineAutofill(doc, documentId, send);
}

type InlineKey =
  | "passkey.signInTitle"
  | "entry.typePasskey"
  | "inline.open"
  | "inline.title"
  | "inline.loading"
  | "inline.empty"
  | "inline.emptyBank"
  | "inline.locked"
  | "inline.lockedDetail"
  | "inline.lockedFillDetail"
  | "inline.signedOut"
  | "inline.signedOutDetail"
  | "inline.openPalladin"
  | "inline.unlockPalladin"
  | "inline.signInPalladin"
  | "inline.unavailable"
  | "inline.openFromToolbar"
  | "inline.filling"
  | "inline.filled"
  | "inline.passwordUpdated"
  | "inline.fillUpdated"
  | "inline.fillAndLogin"
  | "inline.logIn"
  | "inline.noForm"
  | "inline.noFormDetail"
  | "inline.submitNotFound"
  | "inline.submitNotFoundDetail"
  | "inline.blocked"
  | "inline.blockedDetail"
  | "inline.close";

export function startInlineAutofill(
  doc: Document,
  documentId: string,
  send: Send = (command) => chrome.runtime.sendMessage(command),
): {
  performFillRequest(request: FillRequestMessage): FillOutcome;
  invalidateSuggestions(): void;
  isOwnedSurface(element: Element): boolean;
  retryAutomaticFill(): void;
  handleVaultChanged(): void;
  clearSessionState(): void;
  handleSessionChanged(status: SessionStatus): void;
  resolveLoginTarget(loginTargetId: string): LoginTarget | null;
  stop(): void;
} {
  const controller = new InlineAutofillController(doc, documentId, send);
  controller.start();
  return {
    performFillRequest: request => controller.performFillRequest(request),
    invalidateSuggestions: () => controller.invalidateSuggestions(),
    isOwnedSurface: (element: Element) => controller.isOwnedSurface(element),
    retryAutomaticFill: () => controller.retryAutomaticFill(),
    handleVaultChanged: () => controller.handleVaultChanged(),
    clearSessionState: () => controller.clearSessionState(),
    handleSessionChanged: status => controller.handleSessionChanged(status),
    resolveLoginTarget: (loginTargetId: string) => controller.resolveLoginTarget(loginTargetId),
    stop: () => controller.stop(),
  };
}

export function isLoginField(input: HTMLInputElement): boolean {
  return loginTargetFor(input) !== null;
}

function mutationAffectsLoginDiscovery(record: MutationRecord): boolean {
  if (record.type === "childList") return true;
  if (!(record.target instanceof Element)) return false;
  const target = record.target;
  if (record.attributeName === "form") return target instanceof HTMLInputElement;
  if (record.attributeName === "id") return target instanceof HTMLFormElement || target instanceof HTMLInputElement;
  if (["class", "style", "hidden", "aria-hidden", "inert", "disabled", "open", "data-palladin-ignore"]
    .includes(record.attributeName ?? "")) {
    // Ancestors may own inputs in open roots. Keep this callback O(records);
    // the throttled scan decides whether a credential scope is affected.
    return true;
  }
  return target instanceof HTMLInputElement;
}

// Native attachShadow does not emit a document MutationRecord. Probe only
// eligible, already-seen hosts; never patch page prototypes or enter closed roots.
// Native host names: https://dom.spec.whatwg.org/#valid-shadow-host-name
const SHADOW_HOST_TAGS = new Set(['article', 'aside', 'blockquote', 'body', 'div', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span']);
const SHADOW_PROBE_INTERVAL_MS = 250;
const SHADOW_PROBE_BATCH = 256;

class InlineAutofillController {
  private manualLoginPending = false;
  private manualLoginGeneration = 0;
  private automaticTotpUrl: string | null = null;
  private totpScanUrl: string | null = null;
  private attemptedTotp = new WeakSet<HTMLInputElement>();
  private totpGeneration = 0;
  private readonly totpSurfaces = new Map<HTMLInputElement, { host: HTMLElement; panel: HTMLElement; button: HTMLButtonElement; target: HTMLInputElement[] }>();
  private totpPending: { id: string; target: HTMLInputElement[]; url: string; binding: TotpBinding; intent: "automatic" | "manual" } | null = null;
  private readonly widgets = new Map<HTMLInputElement, InlineWidget>();
  private readonly ibanWidgets = new Map<HTMLInputElement, IbanWidget>();
  private ibanPending: PendingIbanFill | null = null;
  private suggestionsDeclined = false;
  private observer: MutationObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private readonly observedInputs = new Set<HTMLInputElement>();
  private positionFrame: number | null = null;
  private readonly layoutRoots = new Set<ShadowRoot>();
  private scanTimer: ReturnType<typeof setTimeout> | null = null;
  private shadowProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private shadowCandidates: WeakRef<Element>[] = [];
  private shadowCursor = 0;
  private locale: UiLocale = "en";
  private theme: ThemePreference = "system";
  private stopped = false;
  private automaticFillUrl: string | null = null;
  private nextLoginTargetId = 1;
  private continuation: { target: LoginTarget; password: HTMLInputElement; passwordParent: HTMLElement;
    entry: InlineAutofillSuggestion; url: string } | null = null;

  constructor(
    private readonly doc: Document,
    private readonly documentId: string,
    private readonly send: Send,
  ) {}

  start(): void {
    const view = this.doc.defaultView;
    if (!view) return;
    if (typeof view.ResizeObserver === "function") {
      this.resizeObserver = new view.ResizeObserver(() => { this.scheduleScan(); this.reposition(); });
    }
    this.scan();
    this.observer = new view.MutationObserver((records) => {
      const pageRecords = records.filter(record => !(record.target instanceof Element && this.isOwnedSurface(record.target)));
      if (pageRecords.some(mutationAffectsLoginDiscovery)) this.scheduleScan();
      // Inputs can move without resizing when a sibling error appears. Do not
      // observe our own positioning writes recursively or scan the whole form
      // just because unrelated page text changed.
      if (pageRecords.length > 0) {
        this.scheduleReposition();
      }
    });
    this.observeOpenRoots();
    view.addEventListener("scroll", this.reposition, true);
    view.addEventListener("resize", this.handleResize);
    this.doc.addEventListener("pointerdown", this.closeOutside, true);
    this.doc.addEventListener("transitionend", this.handleLayoutEnd, true);
    this.doc.addEventListener("animationend", this.handleLayoutEnd, true);
    void this.loadPreferences();
  }

  private observeOpenRoots(): void {
    if (!this.observer) return;
    // Rebuild subscriptions from connected roots; removed components must not
    // retain controls or trigger scans after their document subtree disappears.
    this.observer.disconnect();
    const options: MutationObserverInit = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "type",
        "autocomplete",
        "data-palladin-ignore",
        "name",
        "role",
        "aria-label",
        "disabled",
        "readonly",
        "hidden",
        "aria-hidden",
        "style",
        "class",
        "inert",
        "form",
        "id",
        "open",
      ],
    };
    this.observer.observe(this.doc.documentElement, options);
    const roots = new Set<ShadowRoot>();
    const candidates: WeakRef<Element>[] = [];
    for (const element of queryOpenElements(this.doc, '*')) {
      if (this.isOwnedSurface(element)) continue;
      const root = element.shadowRoot;
      if (!root) {
        if (element instanceof HTMLElement && (element.localName.includes('-') || SHADOW_HOST_TAGS.has(element.localName))) {
          candidates.push(new WeakRef(element));
        }
        continue;
      }
      roots.add(root);
      this.observer.observe(root, options);
      if (!this.layoutRoots.has(root)) {
        // Native transition/animation end events do not cross shadow boundaries.
        root.addEventListener("transitionend", this.handleLayoutEnd, true);
        root.addEventListener("animationend", this.handleLayoutEnd, true);
        this.layoutRoots.add(root);
      }
    }
    this.shadowCandidates = candidates;
    // Retain the rotating cursor across unrelated scans, avoiding starvation of
    // later hosts on a busy SPA. The normal scan removes disconnected hosts.
    this.shadowCursor %= Math.max(1, candidates.length);
    this.scheduleShadowProbe();
    for (const root of this.layoutRoots) {
      if (roots.has(root)) continue;
      root.removeEventListener("transitionend", this.handleLayoutEnd, true);
      root.removeEventListener("animationend", this.handleLayoutEnd, true);
      this.layoutRoots.delete(root);
    }
  }

  private scheduleShadowProbe(): void {
    if (this.stopped || this.shadowProbeTimer !== null || (this.shadowCandidates.length === 0 && this.totpSurfaces.size === 0)) return;
    this.shadowProbeTimer = setTimeout(() => {
      this.shadowProbeTimer = null;
      if (this.stopped) return;
      if (this.totpScanUrl !== this.doc.location.href) this.scheduleScan();
      const count = Math.min(SHADOW_PROBE_BATCH, this.shadowCandidates.length);
      for (let index = 0; index < count; index++) {
        const host = this.shadowCandidates[this.shadowCursor]?.deref();
        this.shadowCursor = (this.shadowCursor + 1) % this.shadowCandidates.length;
        // Cheap native property checks only: no DOM traversal or layout reads.
        if (host?.isConnected && host.ownerDocument === this.doc && host.shadowRoot) this.scheduleScan();
      }
      this.scheduleShadowProbe();
    }, SHADOW_PROBE_INTERVAL_MS);
  }

  stop(): void {
    this.continuation = null;
    this.totpGeneration++; this.totpPending = null;
    for (const surface of this.totpSurfaces.values()) surface.host.remove(); this.totpSurfaces.clear();
    clearAutomaticFillProvenance(this.doc);
    this.stopped = true;
    this.observer?.disconnect();
    if (this.scanTimer !== null) clearTimeout(this.scanTimer);
    this.scanTimer = null;
    if (this.shadowProbeTimer !== null) clearTimeout(this.shadowProbeTimer);
    this.shadowProbeTimer = null;
    this.shadowCandidates = [];
    this.shadowCursor = 0;
    this.resizeObserver?.disconnect();
    this.observedInputs.clear();
    const view = this.doc.defaultView;
    if (this.positionFrame !== null) view?.cancelAnimationFrame(this.positionFrame);
    this.positionFrame = null;
    view?.removeEventListener("scroll", this.reposition, true);
    view?.removeEventListener("resize", this.handleResize);
    this.doc.removeEventListener("pointerdown", this.closeOutside, true);
    this.doc.removeEventListener("transitionend", this.handleLayoutEnd, true);
    this.doc.removeEventListener("animationend", this.handleLayoutEnd, true);
    for (const root of this.layoutRoots) {
      root.removeEventListener("transitionend", this.handleLayoutEnd, true);
      root.removeEventListener("animationend", this.handleLayoutEnd, true);
    }
    this.layoutRoots.clear();
    for (const widget of this.surfaces()) widget.destroy();
    this.widgets.clear(); this.ibanWidgets.clear(); this.ibanPending = null;
  }

  retryAutomaticFill(): void {
    if (this.stopped) return;
    const first = this.widgets.values().next().value as InlineWidget | undefined;
    if (first !== undefined) void first.autoFillPreferredExact();
  }

  handleVaultChanged(): void {
    if (this.stopped) return;
    this.invalidateSuggestions();
    let filledEntryTracked = false;
    for (const widget of this.widgets.values()) {
      filledEntryTracked = widget.checkFilledEntryChange() || filledEntryTracked;
    }
    if (!filledEntryTracked) {
      const first = this.widgets.values().next().value as InlineWidget | undefined;
      if (first !== undefined) void first.autoFillPreferredExact();
    }
  }

  private surfaces(): (InlineWidget | IbanWidget)[] {
    return [...this.widgets.values(), ...this.ibanWidgets.values()];
  }

  private fillIban(request: FillRequestMessage, value: string): FillOutcome {
    const pending = this.ibanPending;
    if (!pending || pending.id !== request.loginTargetId) return { ok: false, reason: 'target-changed' };
    this.ibanPending = null;
    if (this.stopped || request.documentId !== this.documentId || request.intent !== 'manual'
      || pending.url !== this.doc.location.href || this.doc.location.origin !== request.expectedOrigin
      || request.expectedDomain === null || !matchesTab(pending.url, request.expectedDomain)) return { ok: false, reason: 'target-changed' };
    const input = pending.input;
    if (!input.isConnected || input.ownerDocument !== this.doc || !isIbanField(input) || input.value !== '') return { ok: false, reason: 'no-form' };
    setFieldValue(input, value);
    return { ok: true };
  }

  performFillRequest(request: FillRequestMessage): FillOutcome {
    const iban = request.fields.find(field => field.kind === 'iban');
    if (iban && request.loginTargetId !== null) return this.fillIban(request, iban.value);
    const otp = request.fields.find(field => field.kind === 'totp');
    if (otp) {
      const pending = this.totpPending;
      if (!pending || pending.id !== request.loginTargetId || request.documentId !== this.documentId
        || pending.url !== this.doc.location.href || this.doc.location.origin !== request.expectedOrigin
        || request.expectedDomain === null || !matchesTab(pending.url, request.expectedDomain)
        || !pending.binding.current()
        || pending.intent !== request.intent || typeof otp.expiresAt !== 'number' || typeof otp.username !== 'string') return { ok: false, reason: 'target-changed' };
      const outcome = fillTotp(this.doc, pending.target, otp.value, otp.expiresAt, otp.username, pending.intent === 'manual', pending.binding,
        () => this.totpPending === pending && !this.stopped);
      if (this.totpPending === pending) this.totpPending = null;
      return outcome ? { ok: true } : { ok: false, reason: 'target-changed' };
    }
    const target = request.loginTargetId === null ? null : this.resolveLoginTarget(request.loginTargetId);
    const outcome = performBoundFill(this.doc, request, this.doc.location.href, this.documentId, target, () => {
      this.continuation = null;
      this.manualLoginGeneration++; this.manualLoginPending = false;
      this.totpGeneration++; this.totpPending = null;
      this.attemptedTotp = new WeakSet(); this.automaticTotpUrl = null;
      for (const widget of this.widgets.values()) widget.cancelAutomaticFill();
    });
    if (outcome.ok && request.loginTargetId === null && request.fields.some(field => field.kind === 'password')) {
      const matched = [...this.widgets.values()].filter(widget => widget.matchesNativeCredential(request.fields));
      if (matched.length === 1) { matched[0]!.acknowledgeNativeCredential(); this.scheduleScan(); }
    }
    if (outcome.ok && target !== null && request.intent === 'automatic') {
      for (const widget of this.widgets.values()) widget.acknowledgeAutomaticFill(request.loginTargetId!, target);
    }
    return outcome;
  }

  handleSessionChanged(status: SessionStatus): void {
    this.invalidateSuggestions();
    // A restarted worker may announce only the fresh unlock, with no prior lock event.
    this.clearSessionState();
    if (status === 'unlocked') { this.retryAutomaticFill(); this.scheduleScan(); }
  }

  clearSessionState(): void {
    this.manualLoginPending = false; this.manualLoginGeneration++;
    this.ibanPending = null;
    this.totpGeneration++; this.totpPending = null;
    this.attemptedTotp = new WeakSet();
    this.automaticTotpUrl = null;
    for (const surface of this.totpSurfaces.values()) { surface.panel.replaceChildren(); surface.panel.hidden = true; }
    this.continuation = null;
    clearAutomaticFillProvenance(this.doc);
    for (const widget of this.widgets.values()) widget.clearSessionState();
  }

  invalidateSuggestions(): void {
    for (const widget of this.surfaces()) widget.invalidateSuggestions();
  }

  isOwnedSurface(element: Element): boolean {
    if ([...this.totpSurfaces.values()].some(surface => surface.host === element)) return true;
    for (const widget of this.surfaces()) {
      if (widget.host === element) return true;
    }
    return false;
  }

  resolveLoginTarget(loginTargetId: string): LoginTarget | null {
    for (const widget of this.widgets.values()) {
      const target = widget.takeFillTarget(loginTargetId);
      if (target !== null) return target;
    }
    return null;
  }

  private readonly reposition = (): void => {
    for (const widget of this.surfaces()) widget.reposition();
    for (const surface of this.totpSurfaces.values()) this.positionTotpSurface(surface);
  };

  private scheduleReposition(): void {
    const view = this.doc.defaultView;
    if (!view?.requestAnimationFrame || this.positionFrame !== null || this.stopped) return;
    this.positionFrame = view.requestAnimationFrame(() => {
      this.positionFrame = null;
      if (!this.stopped) this.reposition();
    });
  }

  private readonly handleLayoutEnd = (): void => this.scheduleReposition();

  private readonly handleResize = (): void => {
    this.scheduleScan();
    this.reposition();
  };

  private readonly closeOutside = (event: Event): void => {
    for (const widget of this.surfaces()) {
      if (!event.composedPath().includes(widget.host)) widget.close();
    }
  };

  private scheduleScan(): void {
    if (this.scanTimer !== null || this.stopped) return;
    // Fixed cadence, not a trailing debounce: a busy SPA cannot postpone
    // discovery forever. Geometry updates stay independently frame-coalesced.
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      if (!this.stopped) this.scan();
    }, 100);
  }

  private scan(): void {
    const liveUrl = this.doc.location.href;
    if (this.totpScanUrl !== null && this.totpScanUrl !== liveUrl) {
      this.totpGeneration++; this.totpPending = null;
      this.attemptedTotp = new WeakSet(); this.automaticTotpUrl = null;
    }
    this.totpScanUrl = liveUrl;
    const continuation = this.continuation;
    if (continuation && (this.doc.location.href !== continuation.url
      || continuation.target.sourceDocument !== this.doc || !continuation.target.form.isConnected
      || !continuation.password.isConnected || continuation.password.ownerDocument !== this.doc
      || continuation.password.parentElement !== continuation.passwordParent
      || continuation.target.username?.ownerDocument !== this.doc
      || continuation.target.username.value !== continuation.entry.username)) this.continuation = null;
    if (this.automaticFillUrl !== null && this.automaticFillUrl !== this.doc.location.href) clearAutomaticFillProvenance(this.doc);
    for (const input of this.observedInputs) {
      if (!input.isConnected) { this.resizeObserver?.unobserve(input); this.observedInputs.delete(input); }
    }
    for (const [input, widget] of this.widgets) {
      const currentTarget = input.isConnected ? loginTargetFor(input) : null;
      if (currentTarget === null || !widget.matchesLoginTarget(currentTarget)) {
        if (this.doc.location.hostname === 'idmsa.apple.com' && !widget.didCompleteAutomaticFill()) {
          this.automaticFillUrl = null;
        }
        widget.destroy();
        this.widgets.delete(input);
      } else widget.restoreHost();
    }
    if (this.widgets.size === 0 && this.doc.location.hostname !== 'idmsa.apple.com') {
      this.automaticFillUrl = null;
    }
    for (const input of queryOpenElements<HTMLInputElement>(this.doc, 'input')) {
      if (this.resizeObserver && !this.observedInputs.has(input)) {
        this.resizeObserver.observe(input);
        this.observedInputs.add(input);
      }
      const loginTarget = loginTargetFor(input);
      if (loginTarget === null || this.widgets.has(input)) continue;
      // Capture the deferred control before any identifier input handlers can replace it.
      const deferredPassword = this.doc.location.origin === 'https://tomojdom.pl' && loginTarget.password === null
        ? loginTarget.form.querySelector<HTMLInputElement>('input[type="password"][autocomplete="current-password"]') : null;
      const deferredPasswordParent = deferredPassword?.parentElement ?? null;
      const widget = new InlineWidget({
        doc: this.doc,
        input,
        loginTarget,
        loginTargetId: `login-${this.nextLoginTargetId++}`,
        documentId: this.documentId,
        send: this.send,
        locale: () => this.locale,
        theme: () => resolvedTheme(this.theme, this.doc.defaultView),
        onManualFill: () => {
          this.continuation = null; this.totpGeneration++; this.totpPending = null;
          this.attemptedTotp = new WeakSet(); this.automaticTotpUrl = null; this.manualLoginPending = true;
          return ++this.manualLoginGeneration;
        },
        onManualSettled: (generation, success) => {
          if (this.stopped || generation !== this.manualLoginGeneration) return;
          this.manualLoginPending = false;
          if (!success) this.automaticTotpUrl = this.doc.location.href;
          this.scheduleScan();
        },
        onAutomaticSettled: () => this.scheduleScan(),
        onAutomaticFill: entry => {
          if (this.doc.location.origin !== 'https://tomojdom.pl' || loginTarget.username === null
            || loginTarget.password !== null || loginTarget.sourceDocument !== this.doc
            || deferredPassword === null || deferredPasswordParent === null || !deferredPassword.isConnected
            || deferredPassword.ownerDocument !== this.doc || deferredPassword.parentElement !== deferredPasswordParent
            || !loginTarget.username.isConnected
            || loginTarget.username.value !== entry.username) return;
          this.continuation = { target: loginTarget, password: deferredPassword, passwordParent: deferredPasswordParent,
            entry, url: this.doc.location.href };
          this.scheduleScan();
        },
        closeOthers: () => {
          for (const other of this.surfaces()) if (other !== widget) other.close();
        },
        declined: () => this.suggestionsDeclined,
        decline: () => { this.suggestionsDeclined = true; },
      });
      this.widgets.set(input, widget);
      widget.mount();
      const continuation = this.continuation;
      if (continuation && loginTarget.accountIdentity !== undefined) {
        this.continuation = null;
        if (loginTarget.form === continuation.target.form
          && loginTarget.sourceDocument === continuation.target.sourceDocument
          && loginTarget.accountIdentity === continuation.target.username
          && loginTarget.accountIdentity.value === continuation.entry.username
          && loginTarget.password === continuation.password
          && loginTarget.password.parentElement === continuation.passwordParent
          && loginTarget.password.value === '') {
          void widget.autoFillPreferredExact(continuation.entry);
        }
      }
    }
    this.scanIbanFields();
    this.observeOpenRoots();
    const view = this.doc.defaultView;
    const otpTargets = view && view.top === view ? discoverTotpTargets(this.doc) : [];
    for (const [anchor, surface] of this.totpSurfaces) {
      if (!surface.host.isConnected || !isCurrentTotpTarget(this.doc, surface.target, true)) {
        surface.host.remove(); this.totpSurfaces.delete(anchor);
      }
    }
    for (const target of otpTargets) {
      if (target.every(isFillable) && !this.totpSurfaces.has(target[0]!)) this.mountTotpChooser(target);
    }
    if (otpTargets.length === 1 && otpTargets[0]!.every(isFillable)) {
      const target = otpTargets[0]!;
      const scope = composedForm(target[0]!);
      const loginPending = [...this.widgets.values()].some(widget => widget.ownsForm(scope) && !widget.didCompleteCredentialFill());
      if (!loginPending && !this.manualLoginPending && this.automaticTotpUrl !== this.doc.location.href && !this.attemptedTotp.has(target[0]!)) {
        this.attemptedTotp.add(target[0]!);
        void this.autoFillTotp(target);
      }
    }
    const currentUrl = this.doc.location.href;
    const first = this.widgets.values().next().value as InlineWidget | undefined;
    if (first !== undefined && this.automaticFillUrl !== currentUrl) {
      this.automaticFillUrl = currentUrl;
      void first.autoFillPreferredExact();
    }
  }

  /** Top HTTPS document only: a bank account has no saved site, so an embedded page must never offer it. */
  private scanIbanFields(): void {
    const view = this.doc.defaultView;
    const fields = view && view.top === view && this.doc.location.protocol === 'https:'
      ? discoverIbanFields(this.doc).filter(input => !this.widgets.has(input)) : [];
    for (const [input, widget] of this.ibanWidgets) {
      if (fields.includes(input)) { widget.restoreHost(); continue; }
      widget.destroy(); this.ibanWidgets.delete(input);
    }
    for (const input of fields) {
      if (this.ibanWidgets.has(input)) continue;
      const widget: IbanWidget = new IbanWidget({
        purpose: 'iban', doc: this.doc, input, documentId: this.documentId, send: this.send,
        locale: () => this.locale, theme: () => resolvedTheme(this.theme, this.doc.defaultView),
        closeOthers: () => { for (const other of this.surfaces()) if (other !== widget) other.close(); },
        declined: () => this.suggestionsDeclined, decline: () => { this.suggestionsDeclined = true; },
        begin: () => this.ibanPending = { id: `iban-${this.nextLoginTargetId++}`, input, url: this.doc.location.href },
      });
      this.ibanWidgets.set(input, widget);
      widget.mount();
    }
  }

  private async autoFillTotp(target: HTMLInputElement[]): Promise<void> {
    const generation = this.totpGeneration;
    const url = this.doc.location.href;
    const binding = bindTotpTarget(this.doc, target);
    if (!binding || target.some(input => input.value !== '')) return;
    const raw = await this.send({ channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', documentId: this.documentId, purpose: 'totp' }).catch(() => null);
    if (this.stopped || generation !== this.totpGeneration || this.totpPending?.intent === 'manual' || this.doc.location.href !== url
      || !binding.current() || !isCurrentTotpTarget(this.doc, target) || target.some(input => input.value !== '')
      || !isInlineAutofillResult(raw) || !raw.ok || raw.kind !== 'suggestions' || raw.status !== 'ready') return;
    const entry = raw.entries.find(item => isAutomaticCandidate(item, raw.continuation));
    if (!entry) return;
    this.automaticTotpUrl = url;
    await this.sendTotp(target, entry, 'automatic', binding);
  }

  private async sendTotp(target: HTMLInputElement[], entry: InlineAutofillSuggestion, intent: 'automatic' | 'manual', binding = bindTotpTarget(this.doc, target)): Promise<void> {
    if (!binding || !binding.current()) return;
    const id = `otp-${this.nextLoginTargetId++}`;
    const pending = { id, target, intent, url: binding.url, binding };
    this.totpPending = pending;
    try {
      await this.send({ channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/fill', purpose: 'totp', intent,
        documentId: this.documentId, vaultId: entry.vaultId, entryId: entry.entryId, scope: entry.match, loginTargetId: id });
    } finally { if (this.totpPending === pending) this.totpPending = null; }
  }

  private mountTotpChooser(target: HTMLInputElement[]): void {
    const surface = createClosedSurface(this.doc, 'palladin-autofill');
    const style = this.doc.createElement('style'); style.textContent = INLINE_STYLES;
    const button = this.doc.createElement('button'); button.type = 'button'; button.className = 'launcher';
    button.title = message(this.locale, 'inline.open'); button.setAttribute('aria-label', button.title);
    button.append(createBrandIcon(this.doc));
    const panel = this.doc.createElement('div'); panel.className = 'panel'; panel.hidden = true;
    surface.shadow.append(style, button, panel);
    surface.host.style.setProperty('width', '26px', 'important'); surface.host.style.setProperty('height', '26px', 'important');
    surface.host.dataset['theme'] = resolvedTheme(this.theme, this.doc.defaultView);
    this.doc.documentElement.append(surface.host);
    const state = { host: surface.host, panel, button, target };
    this.totpSurfaces.set(target[0]!, state); this.positionTotpSurface(state);
    button.addEventListener('click', () => { void (async () => {
      const generation = this.totpGeneration;
      const raw = await this.send({ channel: INLINE_AUTOFILL_CHANNEL, type: 'inline/list', purpose: 'totp', documentId: this.documentId }).catch(() => null);
      if (generation !== this.totpGeneration || this.totpSurfaces.get(target[0]!)?.host !== surface.host || !isCurrentTotpTarget(this.doc, target, true)
        || !isInlineAutofillResult(raw) || !raw.ok || raw.kind !== 'suggestions' || raw.status !== 'ready') return;
      const list = this.doc.createElement('div'); list.className = 'list';
      for (const entry of raw.entries) {
        const option = this.doc.createElement('button'); option.type = 'button'; option.className = 'option';
        const text = this.doc.createElement('span'); text.className = 'entry-text';
        const name = this.doc.createElement('strong'); name.textContent = entry.name; text.append(name);
        const detail = this.doc.createElement('span'); detail.className = 'entry-name'; detail.textContent = suggestionDetail(entry); text.append(detail);
        const icon = this.doc.createElement('span'); icon.className = 'entry-icon'; icon.setAttribute('aria-hidden', 'true'); icon.append(createCredentialIcon(this.doc));
        option.append(icon, text);
        option.addEventListener('click', () => {
          this.totpGeneration++; this.totpPending = null;
          panel.hidden = true; void this.sendTotp(target, entry, 'manual');
        });
        list.append(option);
      }
      if (raw.entries.length === 0) {
        const status = this.doc.createElement('div'); status.className = 'status';
        status.textContent = message(this.locale, 'inline.empty'); list.replaceChildren(status);
      }
      panel.replaceChildren(createInlineTitle(this.doc, this.locale, () => { panel.hidden = true; }), list); panel.hidden = false;
    })(); });
  }

  private positionTotpSurface(surface: { host: HTMLElement; panel: HTMLElement; target: HTMLInputElement[] }): void {
    const rect = surface.target[0]!.getBoundingClientRect();
    const view = this.doc.defaultView;
    if (rect.width < 40 || rect.height < 20 || rect.bottom < 0 || rect.top > (view?.innerHeight ?? 0)) {
      surface.host.style.setProperty('display', 'none', 'important'); return;
    }
    const edgeGap = Math.min(18, Math.max(8, (rect.height - 26) / 2));
    const left = Math.max(4, trailingLauncherLeft(surface.target[0]!, 26, edgeGap));
    surface.host.style.setProperty('display', 'block', 'important');
    surface.host.style.setProperty('left', `${left}px`, 'important');
    surface.host.style.setProperty('top', `${Math.max(4, rect.top + (rect.height - 26) / 2)}px`, 'important');
    const width = inlinePanelWidth(rect.width, view?.innerWidth ?? 0);
    if (width > 0) {
      surface.panel.style.width = `${width}px`;
      const panelLeft = Math.min(Math.max(12, rect.right - width), Math.max(12, (view?.innerWidth ?? 0) - width - 12));
      surface.panel.style.left = `${panelLeft - left}px`;
    }
  }

  private async loadPreferences(): Promise<void> {
    let value: unknown = DEFAULT_UI_PREFERENCES;
    try {
      const stored = await chrome.storage.local.get(UI_PREFERENCES_STORAGE_KEY);
      value = stored[UI_PREFERENCES_STORAGE_KEY];
    } catch {
      // The inline surface remains usable with system defaults.
    }
    const preferences = parseUiPreferences(value);
    const systemLanguage = chrome.i18n?.getUILanguage?.() ?? this.doc.documentElement.lang;
    this.locale = resolveUiLocale(preferences.language, systemLanguage);
    this.theme = preferences.theme;
    for (const widget of this.surfaces()) widget.refreshPreferences();
    for (const surface of this.totpSurfaces.values()) {
      surface.host.dataset['theme'] = resolvedTheme(this.theme, this.doc.defaultView);
      surface.button.title = message(this.locale, 'inline.open'); surface.button.setAttribute('aria-label', surface.button.title);
    }
  }
}

/** Follows the field width, but a narrow field (one code digit) must not crush the menu to its title. */
export function inlinePanelWidth(fieldWidth: number, viewportWidth: number): number {
  return Math.min(344, Math.max(fieldWidth, 280), Math.max(0, viewportWidth - 24));
}

function createInlineTitle(doc: Document, locale: UiLocale, onClose: () => void): HTMLDivElement {
  const title = doc.createElement('div'); title.className = 'title';
  const icon = createBrandIcon(doc); icon.className = 'title-icon';
  const wordmark = doc.createElement('span'); wordmark.className = 'wordmark'; wordmark.textContent = 'Palladin';
  const suffix = doc.createElement('span'); suffix.className = 'wordmark-tld'; suffix.textContent = '.io'; wordmark.append(suffix);
  title.setAttribute('aria-label', message(locale, 'inline.title'));
  const close = doc.createElement('button'); close.type = 'button'; close.className = 'inline-close';
  close.setAttribute('aria-label', message(locale, 'inline.close'));
  close.append(createIcon(doc, 'M6 6l12 12M18 6 6 18', '0 0 24 24'));
  close.addEventListener('click', onClose);
  title.append(icon, wordmark, close);
  return title;
}

interface InlineSurfaceOptions {
  readonly purpose?: "iban";
  readonly doc: Document;
  readonly input: HTMLInputElement;
  readonly documentId: string;
  readonly send: Send;
  readonly locale: () => UiLocale;
  readonly theme: () => "light" | "dark";
  readonly closeOthers: () => void;
  /** After the user closes the suggestions, focus alone does not reopen them until the page reloads. */
  readonly declined: () => boolean;
  readonly decline: () => void;
}

interface InlineWidgetOptions extends InlineSurfaceOptions {
  readonly loginTarget: LoginTarget;
  readonly loginTargetId: string;
  readonly onAutomaticFill: (entry: InlineAutofillSuggestion) => void;
  readonly onManualFill: () => number;
  readonly onManualSettled: (generation: number, success: boolean) => void;
  readonly onAutomaticSettled: () => void;
}

interface PendingInlineFill {
  readonly id: string;
  readonly target: LoginTarget;
  readonly url: string;
  readonly manual: boolean;
  readonly entry: InlineAutofillSuggestion;
  initialValues: string | null;
}

/** The launcher at one page field and its closed panel; what a row means belongs to the subclass. */
abstract class InlineSurface<Options extends InlineSurfaceOptions> {
  readonly host: HTMLElement;
  private readonly shadow: ShadowRoot;
  private readonly button: HTMLButtonElement;
  protected readonly panel: HTMLDivElement;
  protected openGeneration = 0;
  private suggestionGeneration = 0;
  private suggestionsInFlight: Promise<unknown> | null = null;
  protected destroyed = false;

  constructor(protected readonly options: Options) {
    const surface = createClosedSurface(options.doc, "palladin-autofill");
    this.host = surface.host;
    this.host.setAttribute("data-palladin-inline", "");
    this.host.style.setProperty("width", "26px", "important");
    this.host.style.setProperty("height", "26px", "important");
    this.shadow = surface.shadow;
    const style = options.doc.createElement("style");
    style.textContent = INLINE_STYLES;
    this.shadow.append(style);
    this.button = options.doc.createElement("button");
    this.button.type = "button";
    this.button.className = "launcher";
    this.button.append(createBrandIcon(options.doc));
    this.panel = options.doc.createElement("div");
    this.panel.className = "panel";
    this.panel.hidden = true;
    this.shadow.append(this.button, this.panel);
  }

  protected abstract createRow(entry: InlineAutofillSuggestion): HTMLElement;

  protected offersOnFocus(): boolean { return true; }

  destroy(): void {
    this.destroyed = true;
    this.invalidateSuggestions();
    this.options.input.removeEventListener("focus", this.handleFocus);
    this.host.remove();
    this.openGeneration += 1;
  }

  mount(): void {
    this.refreshPreferences();
    this.options.doc.documentElement.append(this.host);
    this.options.input.addEventListener("focus", this.handleFocus);
    this.button.addEventListener("pointerdown", (event) => event.preventDefault());
    this.button.addEventListener("click", () => {
      // Only an explicit shield click leaves the page input, dismissing its native chooser.
      this.button.focus({ preventScroll: true });
      void this.open("launcher");
    });
    this.reposition();
    this.options.doc.defaultView?.requestAnimationFrame?.(() => this.reposition());
  }

  /** Restore only the owned host, preserving listeners, fill state and operation identity. */
  restoreHost(): void {
    if (this.destroyed || this.host.isConnected) return;
    this.options.doc.documentElement.append(this.host);
    this.reposition();
  }

  close(): void {
    this.panel.hidden = true;
    this.panel.replaceChildren();
    this.openGeneration += 1;
  }

  invalidateSuggestions(): void {
    this.suggestionGeneration += 1;
    this.suggestionsInFlight = null;
    this.close();
  }

  refreshPreferences(): void {
    this.host.dataset["theme"] = this.options.theme();
    this.button.title = message(this.options.locale(), "inline.open");
    this.button.setAttribute("aria-label", this.button.title);
  }

  reposition(): void {
    const rect = this.options.input.getBoundingClientRect();
    const view = this.options.doc.defaultView;
    if (rect.width < 40 || rect.height < 20 || rect.bottom < 0 || rect.top > (view?.innerHeight ?? 0)) {
      this.host.style.setProperty("display", "none", "important");
      return;
    }
    // Match the visual inset of common password visibility controls: derive a
    // quiet trailing gap from the live control height instead of trusting page
    // padding, which often reserves space for unrelated validation widgets.
    const edgeGap = Math.min(18, Math.max(8, (rect.height - 26) / 2));
    const hostLeft = Math.max(4, trailingLauncherLeft(this.options.input, 26, edgeGap));
    this.host.style.setProperty("display", "block", "important");
    this.host.style.setProperty("left", `${hostLeft}px`, "important");
    this.host.style.setProperty("top", `${Math.max(4, rect.top + (rect.height - 26) / 2)}px`, "important");

    // Keep the closed-shadow chooser inside the viewport even on narrow login
    // columns or high browser zoom. Coordinates are relative to the launcher.
    const viewportWidth = view?.innerWidth ?? 0;
    if (viewportWidth > 0) {
      const panelWidth = inlinePanelWidth(rect.width, viewportWidth);
      this.panel.style.width = `${panelWidth}px`;
      const desiredLeft = Math.min(
        Math.max(12, rect.right - panelWidth),
        Math.max(12, viewportWidth - panelWidth - 12),
      );
      this.panel.style.left = `${desiredLeft - hostLeft}px`;
    }
  }

  private readonly handleFocus = (): void => {
    // document_start can run before the page's final styles/layout. Always bind
    // the launcher to the live field geometry immediately before showing it.
    this.reposition();
    // Page-authored autofocus must not open UI over the page. Automatic exact-
    // host filling is a separate, one-shot path below; the chooser opens only
    // for an actual browser user activation.
    const activated = this.options.doc.defaultView?.navigator.userActivation?.isActive === true;
    if (activated && this.offersOnFocus() && !this.options.declined()) void this.open("focus");
  };

  protected async loadSuggestions(): Promise<unknown> {
    if (this.suggestionsInFlight !== null) return this.suggestionsInFlight;
    const generation = this.suggestionGeneration;
    const request = (async (): Promise<unknown> => {
      try {
        const raw = await this.options.send({
          channel: INLINE_AUTOFILL_CHANNEL,
          type: "inline/list",
          documentId: this.options.documentId,
          ...(this.options.purpose ? { purpose: this.options.purpose } : {}),
        });
        if (generation !== this.suggestionGeneration) return null;
        return raw;
      } catch {
        return null;
      }
    })();
    this.suggestionsInFlight = request;
    try {
      return await request;
    } finally {
      if (this.suggestionsInFlight === request) this.suggestionsInFlight = null;
    }
  }

  private async open(source: "focus" | "launcher"): Promise<void> {
    this.options.closeOthers();
    this.close();
    const generation = ++this.openGeneration;
    if (source === "launcher") {
      this.panel.hidden = false;
      this.renderLoading();
    }
    const raw = await this.loadSuggestions();
    if (generation !== this.openGeneration) return;
    if (!isInlineAutofillResult(raw) || !raw.ok || raw.kind !== "suggestions") {
      if (source === "focus") return;
      this.panel.hidden = false;
      this.renderStatus("inline.unavailable");
      return;
    }
    if (source === "focus" && (raw.status !== "ready" || raw.entries.length === 0)) return;
    this.panel.hidden = false;
    if (raw.status === "locked") return this.renderSessionRequired("locked");
    if (raw.status === "signed-out") return this.renderSessionRequired("signed-out");
    if (raw.entries.length === 0) return this.renderStatus(this.options.purpose === "iban" ? "inline.emptyBank" : "inline.empty");
    this.renderSuggestions(raw.entries);
  }

  private renderSessionRequired(sessionStatus: "locked" | "signed-out"): void {
    const locked = sessionStatus === "locked";
    const open = this.options.doc.createElement("button");
    open.type = "button";
    open.className = "notice-action open-palladin";
    open.textContent = message(this.options.locale(), locked ? "inline.unlockPalladin" : "inline.signInPalladin");
    open.addEventListener("click", () => void this.openPalladin());
    this.renderNotice(locked ? "inline.locked" : "inline.signedOut", open,
      locked && this.options.purpose === "iban" ? message(this.options.locale(), "inline.lockedFillDetail") : undefined);
  }

  /** One row like a suggestion: icon, a short title, one detail line and an optional action. */
  protected renderNotice(key: NoticeKey, action?: HTMLButtonElement, detailText?: string): void {
    const notice = NOTICES[key];
    const row = this.options.doc.createElement("div");
    row.className = "notice-row";
    row.setAttribute("role", "status");
    const line = this.options.doc.createElement("div");
    line.className = "notice-line";
    const icon = this.options.doc.createElement("span");
    icon.className = "notice-icon";
    icon.append(createIcon(this.options.doc, notice.icon, "0 0 24 24"));
    const text = this.options.doc.createElement("span");
    text.className = "entry-text";
    const title = this.options.doc.createElement("strong");
    title.textContent = message(this.options.locale(), key);
    const detail = this.options.doc.createElement("span");
    detail.className = "entry-name";
    detail.textContent = detailText ?? (notice.detail ? message(this.options.locale(), notice.detail) : "");
    text.append(title, detail);
    line.append(icon, text);
    row.append(line);
    if (action) row.append(action);
    this.panel.replaceChildren(this.createTitle(), this.createCountdown(), row);
  }

  private async openPalladin(): Promise<void> {
    let raw: unknown;
    try {
      raw = await this.options.send({
        channel: INLINE_AUTOFILL_CHANNEL,
        type: "inline/open-palladin",
        documentId: this.options.documentId,
      });
    } catch {
      raw = null;
    }
    if (isInlineAutofillResult(raw) && raw.ok && raw.kind === "surface" && raw.status === "opened") {
      this.close();
      return;
    }
    this.renderStatus("inline.openFromToolbar");
  }

  private renderSuggestions(entries: readonly InlineAutofillSuggestion[]): void {
    const title = this.createTitle();
    const list = this.options.doc.createElement("div");
    list.className = "list";
    list.append(...entries.map(entry => this.createRow(entry)));
    const from = this.panel.hidden ? 0 : this.panel.getBoundingClientRect().height;
    this.panel.replaceChildren(title, this.createCountdown(), list);
    this.growFrom(from);
  }

  private growFrom(from: number): void {
    const view = this.options.doc.defaultView;
    if (!from || typeof this.panel.animate !== "function" || view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const to = this.panel.getBoundingClientRect().height;
    if (Math.abs(to - from) < 1) return;
    this.panel.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 240, easing: "ease-out" });
  }

  /** The chosen row keeps its place; its arrow turns into a spinner and the countdown stops. */
  protected showBusy(row: HTMLElement, action: HTMLElement): void {
    this.panel.querySelector(".inline-countdown")?.remove();
    for (const button of this.panel.querySelectorAll<HTMLButtonElement>(".option, .submit-login")) button.disabled = true;
    row.dataset["busy"] = "true";
    const spinner = this.options.doc.createElement("i");
    spinner.className = "spinner";
    action.replaceChildren(spinner);
  }

  private renderLoading(): void {
    const loading = this.options.doc.createElement("div");
    loading.className = "loading";
    loading.setAttribute("role", "status");
    loading.setAttribute("aria-label", message(this.options.locale(), "inline.loading"));
    // One placeholder row; the panel then grows to the real list.
    {
      const row = this.options.doc.createElement("div");
      row.className = "loading-row";
      const text = this.options.doc.createElement("span");
      text.className = "loading-lines";
      text.append(
        this.options.doc.createElement("i"),
        this.options.doc.createElement("i"),
      );
      const action = this.options.doc.createElement("i");
      action.className = "loading-action";
      row.append(text, action);
      loading.append(row);
    }
    this.panel.replaceChildren(this.createTitle(), loading);
  }

  /** The menu closes itself when the countdown under the header ends, like the one-click sign-in toast. */
  private createCountdown(): HTMLDivElement {
    const countdown = this.options.doc.createElement("div");
    countdown.className = "inline-countdown";
    countdown.setAttribute("aria-hidden", "true");
    countdown.addEventListener("animationend", () => this.close());
    return countdown;
  }

  private createTitle(): HTMLDivElement {
    return createInlineTitle(this.options.doc, this.options.locale(), () => { this.options.decline(); this.close(); });
  }

  protected renderStatus(key: InlineKey): void {
    if (isNoticeKey(key)) return this.renderNotice(key);
    const status = this.options.doc.createElement("div");
    status.className = "status";
    status.textContent = message(this.options.locale(), key);
    // Progress and the brief "filled" state close on their own; every other message counts down.
    const settled = key !== "inline.filling" && key !== "inline.filled";
    this.panel.replaceChildren(...[this.createTitle(), settled ? this.createCountdown() : null, status]
      .filter((node): node is HTMLDivElement => node !== null));
  }

  /** One suggestion as a button: type or site icon, name and one detail line. */
  protected createOption(entry: InlineAutofillSuggestion, detailText: string, typeIcon: () => SVGSVGElement): HTMLButtonElement {
    const option = this.options.doc.createElement("button");
    option.type = "button";
    option.className = "option";
    const text = this.options.doc.createElement("span");
    text.className = "entry-text";
    const primary = this.options.doc.createElement("strong");
    primary.textContent = entry.name;
    const detail = this.options.doc.createElement("span");
    detail.className = "entry-name";
    detail.textContent = detailText;
    text.append(primary, detail);
    const icon = this.options.doc.createElement("span");
    icon.className = "entry-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.append(typeIcon());
    if (entry.iconDataUrl) {
      const image = this.options.doc.createElement("img");
      image.alt = "";
      image.src = entry.iconDataUrl;
      image.addEventListener("error", () => icon.replaceChildren(typeIcon()), { once: true });
      icon.replaceChildren(image);
    }
    option.append(icon, text);
    return option;
  }
}

class InlineWidget extends InlineSurface<InlineWidgetOptions> {
  private automaticFillInFlight = false;
  private automaticFillRetryRequested = false;
  private automaticFillCompleted = false;
  private manualFillCompleted = false;
  private sessionGeneration = 0;
  private lastFilled: Pick<InlineAutofillSuggestion, "vaultId" | "entryId" | "name" | "updatedAt"> | null = null;
  private nextFillOperation = 0;
  private pendingFill: PendingInlineFill | null = null;

  /** A browser-bound delivery can consume only the exact locally initiated operation. */
  takeFillTarget(id: string): LoginTarget | null {
    const pending = this.pendingFill;
    if (!pending || pending.id !== id || pending.initialValues === null) return null;
    const initialValues = pending.initialValues;
    pending.initialValues = null;
    if (this.destroyed || this.options.doc.location.href !== pending.url
      || !isCurrentLoginTarget(pending.target) || loginValueSnapshot(pending.target) !== initialValues) return null;
    return pending.target;
  }

  acknowledgeAutomaticFill(id: string, target: LoginTarget): void {
    const pending = this.pendingFill;
    if (!pending || pending.id !== id || pending.target !== target || pending.manual
      || pending.initialValues !== null || this.destroyed || this.options.doc.location.href !== pending.url) return;
    // The DOM write is confirmed locally before a stage change can destroy this widget.
    this.automaticFillCompleted = true;
    this.options.onAutomaticFill(pending.entry);
  }

  private invalidatePendingFill(): void {
    if (this.pendingFill) {
      this.pendingFill.initialValues = null;
      discardLoginTargetFill(this.pendingFill.target);
    }
    this.pendingFill = null;
  }

  matchesLoginTarget(target: LoginTarget): boolean {
    return target.username === this.options.loginTarget.username
      && target.password === this.options.loginTarget.password
      && target.accountIdentity === this.options.loginTarget.accountIdentity
      && target.form === this.options.loginTarget.form;
  }

  ownsForm(form: HTMLFormElement | null): boolean {
    return form !== null && this.options.loginTarget.form === form;
  }

  matchesNativeCredential(fields: FillRequestMessage['fields']): boolean {
    const target = this.options.loginTarget;
    if (!isCurrentLoginTarget(target)) return false;
    const username = fields.find(field => field.kind === 'username')?.value;
    const password = fields.find(field => field.kind === 'password')?.value;
    return password !== undefined && (target.username !== null || target.password !== null)
      && (target.username === null || (username !== undefined && target.username.value === username))
      && (target.password === null || target.password.value === password);
  }

  acknowledgeNativeCredential(): void { this.manualFillCompleted = true; }

  didCompleteCredentialFill(): boolean {
    return (this.automaticFillCompleted && !this.automaticFillInFlight) || this.manualFillCompleted;
  }

  didCompleteAutomaticFill(): boolean {
    return this.automaticFillCompleted;
  }

  override destroy(): void {
    discardAutomaticFillProvenance(this.options.loginTarget);
    this.invalidatePendingFill();
    super.destroy();
  }

  checkFilledEntryChange(): boolean {
    if (this.lastFilled === null) return false;
    void this.warnIfFilledEntryChanged();
    return true;
  }

  cancelAutomaticFill(): void {
    this.sessionGeneration += 1;
    this.automaticFillRetryRequested = false;
    if (this.pendingFill?.manual === false) this.invalidatePendingFill();
  }

  clearSessionState(): void {
    this.sessionGeneration += 1;
    this.invalidatePendingFill();
    this.lastFilled = null;
    this.manualFillCompleted = false;
    this.automaticFillRetryRequested = false;
  }

  private async warnIfFilledEntryChanged(): Promise<void> {
    const filled = this.lastFilled;
    if (filled === null || this.destroyed) return;
    const raw = await this.loadSuggestions();
    if (this.destroyed || this.lastFilled !== filled
      || !isInlineAutofillResult(raw) || !raw.ok || raw.kind !== "suggestions"
      || raw.status !== "ready") return;
    const current = raw.entries.find((entry) =>
      entry.vaultId === filled.vaultId && entry.entryId === filled.entryId);
    if (current === undefined) {
      this.lastFilled = null;
      return;
    }
    if (current.updatedAt === filled.updatedAt) return;
    this.lastFilled = {
      vaultId: current.vaultId,
      entryId: current.entryId,
      name: current.name,
      updatedAt: current.updatedAt,
    };
    this.showPasswordUpdated(current);
  }

  /** Fill is the same explicit choice as picking the Entry from the list. */
  private showPasswordUpdated(entry: InlineAutofillSuggestion): void {
    this.options.closeOthers();
    this.panel.hidden = false;
    this.openGeneration += 1;
    const fill = this.options.doc.createElement("button");
    fill.type = "button";
    fill.className = "notice-action";
    fill.textContent = message(this.options.locale(), "inline.fillUpdated");
    fill.addEventListener("click", () => void this.fill(entry));
    this.renderNotice("inline.passwordUpdated", fill, [entry.name, entry.username].filter(Boolean).join(" · "));
  }

  /**
   * Fill once when a standard login form appears. The worker orders exact-host
   * results by session recency first and deterministic first match second.
   * A related host enters this path only as the worker-confirmed continuation
   * of an explicit choice made earlier in this tab on the same host.
   */
  async autoFillPreferredExact(continuation?: InlineAutofillSuggestion): Promise<void> {
    if (this.automaticFillCompleted || this.destroyed
      || (this.options.loginTarget.accountIdentity !== undefined && continuation === undefined)) return;
    if (continuation !== undefined && (this.options.doc.location.origin !== 'https://tomojdom.pl'
      || this.options.loginTarget.accountIdentity?.value !== continuation.username)) return;
    if (this.automaticFillInFlight) {
      this.automaticFillRetryRequested = true;
      return;
    }
    const initialValues = loginValueSnapshot(this.options.loginTarget);
    const generation = this.sessionGeneration;
    const url = this.options.doc.location.href;
    if ([this.options.loginTarget.username, this.options.loginTarget.password]
      .some(input => input !== null && input.value !== "")) return;
    this.automaticFillInFlight = true;
    try {
      const raw = await this.loadSuggestions();
      if (this.destroyed || generation !== this.sessionGeneration || this.options.doc.location.href !== url
        || !isCurrentLoginTarget(this.options.loginTarget)
        || loginValueSnapshot(this.options.loginTarget) !== initialValues) {
        return;
      }
      // Locked and signed-out are announced once by the centered sign-in toast, never again at the field.
      if (!isInlineAutofillResult(raw) || !raw.ok || raw.kind !== "suggestions" || raw.status !== "ready") return;
      const preferredExact = raw.entries.find((entry) => isAutomaticCandidate(entry, raw.continuation) && entry.username.length > 0
        && (continuation === undefined || (entry.entryId === continuation.entryId
          && entry.vaultId === continuation.vaultId && entry.username === continuation.username)));
      if (preferredExact !== undefined) {
        this.automaticFillCompleted = await this.fill(preferredExact, false, true);
      }
    } finally {
      this.automaticFillInFlight = false;
      this.options.onAutomaticSettled();
      if (this.automaticFillRetryRequested && !this.automaticFillCompleted && !this.destroyed) {
        this.automaticFillRetryRequested = false;
        void this.autoFillPreferredExact();
      }
    }
  }

  protected createRow(entry: InlineAutofillSuggestion): HTMLElement {
    const row = this.options.doc.createElement("div");
    row.className = "option-row";
    const passkey = entry.kind === "passkey";
    const option = this.createOption(entry,
      passkey ? `${message(this.options.locale(), "entry.typePasskey")} · ${suggestionDetail(entry)}` : suggestionDetail(entry),
      () => passkey ? createPasskeyIcon(this.options.doc) : createCredentialIcon(this.options.doc));
    const submit = this.options.doc.createElement("button");
    submit.type = "button";
    submit.className = "submit-login";
    submit.title = message(this.options.locale(), passkey ? "passkey.signInTitle" : "inline.fillAndLogin");
    submit.setAttribute("aria-label", `${submit.title}: ${entry.username || entry.name}`);
    submit.append(createIcon(this.options.doc, "M3 8h9M8.5 4.5 12 8l-3.5 3.5", "0 0 16 16"));
    const choose = (submitAfterFill: boolean) => {
      this.showBusy(row, submit);
      if (passkey) { void this.signInWithPasskey(entry); return; }
      void this.fill(entry, submitAfterFill, false, true);
    };
    option.addEventListener("click", () => choose(false));
    submit.addEventListener("click", () => choose(true));
    row.append(option, submit);
    return row;
  }

  /** One click signs the page's pending request; no field is written. */
  private async signInWithPasskey(entry: InlineAutofillSuggestion): Promise<void> {
    const generation = this.openGeneration;
    const raw = await this.options.send({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/passkey",
      documentId: this.options.documentId, vaultId: entry.vaultId, entryId: entry.entryId }).catch(() => null);
    if (this.destroyed || generation !== this.openGeneration) return;
    if (isInlineAutofillResult(raw) && raw.ok && raw.kind === "fill" && raw.status === "filled") this.close();
    else this.renderStatus("inline.unavailable");
  }

  private async fill(
    entry: InlineAutofillSuggestion,
    submitAfterFill = false,
    silent = false,
    progressShown = false,
  ): Promise<boolean> {
    let manualGeneration: number | null = null;
    if (!silent) {
      this.manualFillCompleted = false;
      this.sessionGeneration += 1;
      manualGeneration = this.options.onManualFill();
      discardAutomaticFillProvenance(this.options.loginTarget);
      // An explicit choice cancels continuation even if its chooser became stale.
      this.invalidatePendingFill();
    }
    if (!isCurrentLoginTarget(this.options.loginTarget)) {
      if (manualGeneration !== null) this.options.onManualSettled(manualGeneration, false);
      if (!silent) this.renderStatus("inline.noForm");
      return false;
    }
    // The latest explicit choice supersedes a pending passive/explicit request.
    // A passive retry cannot displace the user's outstanding choice.
    if (silent) {
      if (this.pendingFill?.manual) return false;
      this.invalidatePendingFill();
    }
    const operation: PendingInlineFill = {
      id: `${this.options.loginTargetId}:fill-${++this.nextFillOperation}`,
      target: { ...this.options.loginTarget },
      url: this.options.doc.location.href,
      manual: !silent,
      entry,
      initialValues: loginValueSnapshot(this.options.loginTarget),
    };
    this.pendingFill = operation;
    let succeeded = false;
    let workerFilled = false;
    try {
      if (!silent && !progressShown) this.renderStatus("inline.filling");
      let raw: unknown;
      try {
        raw = await this.options.send({
          channel: INLINE_AUTOFILL_CHANNEL,
          type: "inline/fill",
          intent: silent ? "automatic" : "manual",
          documentId: this.options.documentId,
          vaultId: entry.vaultId,
          entryId: entry.entryId,
          scope: entry.match,
          loginTargetId: operation.id,
        });
      } catch {
        raw = null;
      }
      workerFilled = isInlineAutofillResult(raw) && raw.ok && raw.kind === "fill" && raw.status === "filled";
      if (this.pendingFill !== operation || this.destroyed) return false;
      if (!isInlineAutofillResult(raw) || !raw.ok || raw.kind !== "fill") {
        if (!silent) this.renderStatus("inline.unavailable");
        return false;
      }
      if (raw.status === "filled" && submitAfterFill) {
        const submitted = await submitFilledLoginTarget(operation.target,
          () => !this.destroyed && this.pendingFill === operation && this.options.doc.location.href === operation.url);
        if (submitted !== 'submitted') {
          // The values are already in the page; only a missing action is safe to hand back to the user.
          if (!silent && !this.destroyed && this.pendingFill === operation) {
            this.renderStatus(submitted === 'no-action' ? "inline.submitNotFound" : "inline.noForm");
          }
          if (submitted === 'no-action') {
            void Promise.resolve(this.options.send({
              channel: INLINE_AUTOFILL_CHANNEL,
              type: "inline/submit-unavailable",
              documentId: this.options.documentId,
            })).catch(() => undefined);
          }
          return false;
        }
      }
      if (raw.status === "filled") {
        this.lastFilled = {
          vaultId: entry.vaultId,
          entryId: entry.entryId,
          name: entry.name,
          updatedAt: entry.updatedAt,
        };
      }
      if (!silent) {
        this.renderStatus(raw.status === "filled"
          ? "inline.filled"
          : raw.status === "no-form"
            ? "inline.noForm"
            : raw.status === "unavailable" ? "inline.unavailable" : "inline.blocked");
        if (raw.status === "filled") setTimeout(() => this.close(), 700);
      }
      succeeded = raw.status === "filled";
      if (!silent && succeeded) this.manualFillCompleted = true;
      return succeeded;
    } finally {
      if (manualGeneration !== null) this.options.onManualSettled(manualGeneration, succeeded || (this.destroyed && workerFilled));
      if (this.pendingFill === operation) this.invalidatePendingFill();
    }
  }
}

interface PendingIbanFill { readonly id: string; readonly input: HTMLInputElement; readonly url: string }

interface IbanWidgetOptions extends InlineSurfaceOptions {
  readonly purpose: "iban";
  /** Registers the one field and page a worker delivery may write to. */
  readonly begin: () => PendingIbanFill;
}

/** Saved bank accounts at an empty IBAN field: filled only by an explicit choice, never over a value, never submitted. */
class IbanWidget extends InlineSurface<IbanWidgetOptions> {
  override mount(): void {
    super.mount();
    this.options.input.addEventListener("input", this.handleInput);
  }

  override destroy(): void {
    this.options.input.removeEventListener("input", this.handleInput);
    super.destroy();
  }

  override reposition(): void {
    if (this.options.input.value === "") return super.reposition();
    this.host.style.setProperty("display", "none", "important");
  }

  protected override offersOnFocus(): boolean { return this.options.input.value === ""; }

  private readonly handleInput = (): void => {
    if (this.options.input.value !== "") this.close();
    this.reposition();
  };

  protected createRow(entry: InlineAutofillSuggestion): HTMLElement {
    const row = this.options.doc.createElement("div");
    row.className = "option-row";
    const option = this.createOption(entry, suggestionDetail(entry), () => createTypeIcon(this.options.doc, BANK_GLYPH));
    option.addEventListener("click", () => {
      this.showBusy(row, option.querySelector<HTMLElement>(".entry-icon")!);
      void this.fill(entry);
    });
    row.append(option);
    return row;
  }

  private async fill(entry: InlineAutofillSuggestion): Promise<void> {
    const generation = this.openGeneration;
    const raw = await this.options.send({ channel: INLINE_AUTOFILL_CHANNEL, type: "inline/fill", purpose: "iban", intent: "manual",
      documentId: this.options.documentId, vaultId: entry.vaultId, entryId: entry.entryId, scope: "exact",
      loginTargetId: this.options.begin().id }).catch(() => null);
    if (this.destroyed || generation !== this.openGeneration) return;
    const status = isInlineAutofillResult(raw) && raw.ok && raw.kind === "fill" ? raw.status : "unavailable";
    if (status === "filled") this.close();
    else this.renderStatus(status === "no-form" ? "inline.noForm" : status === "blocked" ? "inline.blocked" : "inline.unavailable");
  }
}

const NOTICES = {
  "inline.locked": { icon: "M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z", detail: "inline.lockedDetail" },
  "inline.signedOut": { icon: "M12 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM5 20a7 7 0 0 1 14 0", detail: "inline.signedOutDetail" },
  "inline.blocked": { icon: "M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6zM12 9v4M12 16h.01", detail: "inline.blockedDetail" },
  "inline.noForm": { icon: "M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17zM12 8v4.5M12 16h.01", detail: "inline.noFormDetail" },
  "inline.submitNotFound": { icon: "M9 4v10l2.5-2.5L14 17l2-1-2.5-5H17z", detail: "inline.submitNotFoundDetail" },
  "inline.passwordUpdated": { icon: "M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4", detail: null },
} as const satisfies Record<string, { icon: string; detail: InlineKey | null }>;
type NoticeKey = keyof typeof NOTICES;

function isNoticeKey(key: InlineKey): key is NoticeKey {
  return Object.hasOwn(NOTICES, key);
}

function loginValueSnapshot(target: LoginTarget): string {
  return JSON.stringify([target.username?.value ?? null, target.password?.value ?? null]);
}

function message(locale: UiLocale, key: InlineKey): string {
  const catalog = locale === "pl" ? pl : en;
  return catalog[key];
}

/** The account leads so truncation never hides what distinguishes the choice. */
export function suggestionDetail(entry: InlineAutofillSuggestion): string {
  const account = entry.username && entry.username !== entry.name ? entry.username : "";
  const relatedHost = entry.match === "related" && entry.urlDomain !== entry.name ? entry.urlDomain : "";
  return [account, entry.vaultName, relatedHost].filter(Boolean).join(" · ");
}

function resolvedTheme(preference: ThemePreference, view: Window | null): "light" | "dark" {
  if (preference === "light" || preference === "dark") return preference;
  return view?.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function createCredentialIcon(doc: Document): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const icon = doc.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("class", "credential-icon");
  icon.setAttribute("aria-hidden", "true");
  // Lucide KeyRound, matching the Credential fallback in the extension panel.
  const path = doc.createElementNS(ns, "path");
  path.setAttribute("d", "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z");
  const circle = doc.createElementNS(ns, "circle");
  circle.setAttribute("cx", "16.5");
  circle.setAttribute("cy", "7.5");
  circle.setAttribute("r", ".5");
  circle.setAttribute("fill", "currentColor");
  icon.append(path, circle);
  return icon;
}

function createPasskeyIcon(doc: Document): SVGSVGElement {
  return createTypeIcon(doc, PASSKEY_GLYPH);
}

function createTypeIcon(doc: Document, glyph: string): SVGSVGElement {
  const icon = createIcon(doc, glyph, "0 0 24 24");
  icon.setAttribute("class", "credential-icon");
  return icon;
}

function createIcon(doc: Document, d: string, viewBox: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const icon = doc.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", viewBox);
  icon.setAttribute("aria-hidden", "true");
  const path = doc.createElementNS(ns, "path");
  path.setAttribute("d", d);
  icon.append(path);
  return icon;
}

function createBrandIcon(doc: Document): HTMLImageElement {
  const image = doc.createElement("img");
  image.src = palladinIconUrl;
  image.alt = "";
  image.setAttribute("aria-hidden", "true");
  return image;
}

export const INLINE_STYLES = `
  :host { color-scheme:light; font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  :host([data-theme="dark"]) { color-scheme:dark; }
  * { box-sizing:border-box; }
  .panel {
    --cv-primary:#E54645; --cv-primary-hover:#d43e3e; --cv-primary-rgb:229 70 69;
    --cv-card-bg:#fff; --cv-t1:#0c0e12; --cv-t2:#3d4e66; --cv-t3:#5a6478;
    --cv-border:rgba(12,14,18,.08); --cv-secondary-border:rgba(12,14,18,.12);
    --cv-hover:rgba(12,14,18,.025); --cv-skeleton:rgba(61,78,102,.12);
    position:absolute; top:34px; left:0; width:min(344px, calc(100vw - 24px)); overflow:hidden;
    border:1px solid var(--cv-secondary-border); border-radius:12px; background:var(--cv-card-bg);
    color:var(--cv-t1); box-shadow:0 12px 25px rgb(0 0 0 / .16),0 2px 5px rgb(0 0 0 / .06); pointer-events:auto;
  }
  :host([data-theme="dark"]) .panel {
    --cv-card-bg:#191c20; --cv-t1:#e8eaed; --cv-t2:#b8c5d4; --cv-t3:#8a95a6;
    --cv-border:rgba(232,234,237,.09); --cv-secondary-border:rgba(232,234,237,.16);
    --cv-hover:rgba(232,234,237,.04); --cv-skeleton:rgba(232,234,237,.14);
    box-shadow:0 12px 25px rgb(0 0 0 / .32),0 2px 5px rgb(0 0 0 / .12);
  }
  button { font:inherit; letter-spacing:normal; text-transform:none; }
  .launcher { width:26px; height:26px; padding:2px; border:0; border-radius:8px; background:transparent; box-shadow:none; cursor:pointer; pointer-events:auto; }
  .launcher:hover, .launcher:focus-visible { background:rgba(229,70,69,.1); outline:2px solid rgba(229,70,69,.3); outline-offset:1px; }
  .launcher img { display:block; width:22px; height:22px; object-fit:contain; }
  .title { position:relative; isolation:isolate; display:flex; align-items:center; gap:8px; padding:11px 14px; border-bottom:1px solid var(--cv-border); background:linear-gradient(110deg, color-mix(in srgb, var(--cv-t3) 4%, var(--cv-card-bg)), var(--cv-card-bg)); }
  .title::before { content:""; position:absolute; inset:0; z-index:-1; pointer-events:none; background:url('${brandGrainUrl}') repeat; background-size:180px; opacity:.018; mask-image:linear-gradient(to bottom, #000, rgb(0 0 0 / .25)); }
  :host([data-theme="dark"]) .title::before { opacity:.055; }
  .inline-close { margin-left:auto; display:grid; place-items:center; width:28px; height:28px; padding:0; border:0; border-radius:6px; background:transparent; color:var(--cv-t2); cursor:pointer; }
  .inline-close:hover { background:var(--cv-hover); color:var(--cv-t1); }
  .inline-close:focus-visible { outline:2px solid var(--cv-primary); outline-offset:-2px; }
  .inline-close svg { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; }
  .inline-countdown { position:relative; height:0; }
  .inline-countdown::after { content:""; position:absolute; left:0; right:0; top:-1px; height:2px; transform-origin:left; transform:scaleX(0); background:var(--cv-t3); animation:inline-countdown 12s linear forwards; }
  .panel:hover .inline-countdown::after, .panel:focus-within .inline-countdown::after { animation-play-state:paused; }
  @keyframes inline-countdown { to { transform:scaleX(1); } }
  .title-icon { display:block; width:20px; height:20px; object-fit:contain; }
  .wordmark { font-size:14px; line-height:1.35; font-weight:800; letter-spacing:-.3px; }
  .wordmark-tld { color:var(--cv-primary); }
  .list { display:flex; flex-direction:column; max-height:264px; overflow:auto; scrollbar-width:thin; scrollbar-color:var(--cv-secondary-border) transparent; }
  .option-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; padding:12px; flex-shrink:0; }
  .option-row + .option-row { border-top:1px solid var(--cv-border); }
  .list .option-row { animation:inline-row-in 200ms ease-out both; }
  @keyframes inline-row-in { from { opacity:0; } to { opacity:1; } }
  .option-row:hover { background:var(--cv-hover); }
  .option { display:flex; width:100%; align-items:center; gap:10px; min-width:0; min-height:52px; padding:0; border:0; background:transparent; color:inherit; text-align:left; cursor:pointer; }
  .option:focus-visible { outline:2px solid var(--cv-primary); outline-offset:-3px; border-radius:8px; }
  .entry-icon { display:flex; align-items:center; justify-content:center; flex:0 0 32px; width:32px; height:32px; border-radius:8px; background:var(--cv-hover); }
  .entry-icon:has(> img) { overflow:hidden; background:transparent; }
  .entry-icon > img { display:block; width:100%; height:100%; object-fit:cover; }
  .credential-icon { flex-shrink:0; width:22px; height:22px; color:var(--cv-t2); fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
  .submit-login { display:inline-flex; align-items:center; justify-content:center; width:32px; min-height:32px; padding:0; border:1px solid var(--cv-secondary-border); border-radius:6px; background:var(--cv-card-bg); color:var(--cv-t1); cursor:pointer; }
  .submit-login:hover { background:var(--cv-hover); }
  .submit-login svg { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
  .option:disabled, .submit-login:disabled { cursor:default; }
  .spinner { display:block; width:14px; height:14px; border:2px solid var(--cv-secondary-border); border-top-color:var(--cv-t1); border-radius:50%; animation:inline-spin .8s linear infinite; }
  @keyframes inline-spin { to { transform:rotate(360deg); } }
  .submit-login:focus-visible { outline:2px solid var(--cv-primary); outline-offset:2px; }
  .entry-text { flex:1; display:flex; flex-direction:column; min-width:0; gap:2px; }
  .entry-text strong, .entry-text .entry-name, .entry-text small { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .entry-text strong { font-size:13px; line-height:1.35; font-weight:650; }
  .entry-text .entry-name { color:var(--cv-t2); font-size:12px; line-height:1.4; }
  .entry-text small { color:var(--cv-t3); font-size:10px; line-height:1.4; }
  .loading { display:flex; flex-direction:column; }
  .loading-row { display:grid; grid-template-columns:minmax(0,1fr) 32px; align-items:center; min-height:76px; padding:14px; }
  .loading-row + .loading-row { border-top:1px solid var(--cv-border); }
  .loading-lines { display:flex; flex-direction:column; gap:7px; }
  .loading-lines i, .loading-action { display:block; border-radius:6px; background:var(--cv-skeleton); animation:palladin-loading 1.15s ease-in-out infinite alternate; }
  .loading-lines i:first-child { width:62%; height:11px; }
  .loading-lines i:last-child { width:40%; height:8px; }
  .loading-action { width:32px; height:32px; }
  @keyframes palladin-loading { from { opacity:.42; } to { opacity:.88; } }
  @media (prefers-reduced-motion:reduce) { .loading-lines i, .loading-action, .spinner, .list .option-row, .notice-row { animation:none; } .inline-countdown::after { animation-duration:1ms; animation-delay:12s; } }
  .status { padding:16px 14px; color:var(--cv-t2); font-size:13px; line-height:1.5; }
  .notice-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:8px; padding:12px; animation:inline-row-in 200ms ease-out both; }
  .notice-line { display:flex; align-items:center; gap:10px; min-width:0; min-height:52px; }
  .notice-icon { display:grid; place-items:center; flex:0 0 32px; width:32px; height:32px; box-sizing:border-box; border:1px solid var(--cv-secondary-border); border-radius:8px; color:var(--cv-t2); }
  .notice-icon svg { width:18px; height:18px; fill:none; stroke:currentColor; stroke-width:1.8; stroke-linecap:round; stroke-linejoin:round; }
  .notice-action { min-height:32px; padding:0 12px; border:1px solid var(--cv-secondary-border); border-radius:6px; background:var(--cv-card-bg); color:var(--cv-t1); font:600 13px/1 system-ui,-apple-system,"Segoe UI",sans-serif; cursor:pointer; }
  .notice-action:hover { background:var(--cv-hover); }
  .notice-action:focus-visible { outline:2px solid var(--cv-primary); outline-offset:2px; }
`;

/** Exact matches fill passively; a related Entry only as this tab's explicit continuation. */
function isAutomaticCandidate(
  entry: InlineAutofillSuggestion,
  continuation: { readonly vaultId: string; readonly entryId: string } | undefined,
): boolean {
  // A passkey is used only after a click.
  if (entry.kind !== undefined) return false;
  if (continuation !== undefined) return entry.vaultId === continuation.vaultId && entry.entryId === continuation.entryId;
  return entry.match === 'exact';
}
