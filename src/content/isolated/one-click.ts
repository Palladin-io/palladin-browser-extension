import {
  INLINE_AUTOFILL_CHANNEL, generateNonce, isInlineAutofillResult,
  type FillOutcome, type FillRequestMessage, type InlineAutofillSuggestion,
} from '@shared/messaging';
import type { SignInSuggestion } from '@shared/messaging/federated-signin';
import { SIGN_IN_PROVIDER_NAMES } from '@shared/signin/providers';
import { ONE_CLICK_CHANNEL, isOneClickResult, type OneClickResult, type LoginAddressMiss, type LoginFormStage, type OneClickRun, type OneClickStage } from '@shared/messaging/one-click';
import { DEFAULT_UI_PREFERENCES, UI_PREFERENCES_STORAGE_KEY, parseUiPreferences, resolveUiLocale } from '@shared/config/ui-preferences';
import { matchesTab, registrableDomain } from '@shared/security/domain';
import { createAgentInjectDomAccess } from './agent-inject';
import { hasLiveLoginObstacle } from './agent-live-obstacles';
import { isFillable } from './credential-form-analysis';
import { clickWithGetGuard, performBoundFill, submitFilledLoginTarget, type LoginTarget } from './fill';
import { autocompleteTokens, hasOneTimeCodeHint } from './form-semantics';
import { MAX_ONE_CLICK_MUTED, ONE_CLICK_DISABLED_KEY, ONE_CLICK_MUTED_KEY, parseMutedHosts } from '@shared/config/one-click-preferences';
import { capturePageHasError, capturePageHasPasswordForm } from './credential-submission';
import { credentialScopeFor } from './login-controls';
import { composedForm, queryOpenElements } from './open-dom';
import { OneClickToast, type OneClickAccount, type OneClickCopyKey } from './one-click-toast';
import { signInActionFor, verificationActionFor } from './sign-in-action';
import { observeSignInStep, isRegistrationUrl, type CredentialStep, type SignInStep } from './sign-in-step';
import { observeSignedState } from './signed-out';
import { visibleSiteLinks } from './page-links';
import { bindTotpTarget, fillTotp, type TotpBinding } from './totp-target';

const SCAN_DELAY_MS = 700;
const SETTLE_MS = 250;
const STEP_WAIT_MS = 15_000;
const ENTRY_WAIT_MS = 10_000;
/** A single-page login may render its form well after the document. */
const ADDRESS_FORM_WAIT_MS = 6_000;
/** How long a page must stay free of any sign-in step to count as signed in. */
const SIGNED_IN_SETTLE_MS = 5_000;
const MAX_LINK_CHECKS = 20;

type Body = { readonly type: 'start'; readonly vaultId: string; readonly entryId: string }
  | { readonly type: 'resume' | 'dismiss' | 'prompt-missing' | 'session-notice' | 'signed-in' }
  | { readonly type: 'links' | 'settled'; readonly links: readonly string[] }
  | { readonly type: 'navigate'; readonly runId: string }
  | { readonly type: 'address-missed'; readonly runId: string; readonly reason: LoginAddressMiss }
  | { readonly type: 'form'; readonly stage: LoginFormStage }
  | { readonly type: 'step'; readonly runId: string; readonly stage: OneClickStage }
  | { readonly type: 'stop'; readonly runId: string };
type Outcome = 'continue' | 'done' | OneClickCopyKey | 'check';
type Pending =
  | { readonly id: string; readonly kind: 'credential'; readonly target: LoginTarget }
  | { readonly id: string; readonly kind: 'totp'; readonly inputs: HTMLInputElement[]; readonly binding: TotpBinding };

/** Top-frame controller. It proposes; the worker authorizes every stage and value. */
export function startOneClick(doc: Document, documentId: string, isOtherOwnedSurface: (element: Element) => boolean) {
  const view = doc.defaultView!;
  const host = doc.location.hostname.toLowerCase();
  const url = () => doc.location.href;
  let stopped = false, hidden = false, muted = true, shown = false, popupFilled = false, missingReported = false;
  let running: { run: OneClickRun; account: OneClickAccount; cancelled: boolean } | null = null;
  let pending: Pending | null = null;
  let suggestions: readonly InlineAutofillSuggestion[] = [];
  let federated: { items: readonly SignInSuggestion[]; choose(item: SignInSuggestion): 'opened' | 'manual' } | null = null;
  let status: 'unknown' | 'ready' | 'locked' | 'signed-out' | 'none' = 'unknown';
  let timer: ReturnType<typeof setTimeout> | null = null;
  const entryByAccount = new Map<string, InlineAutofillSuggestion | SignInSuggestion>();
  const owned = (element: Element) => toast.isOwnedSurface(element) || isOtherOwnedSurface(element);
  const dom = createAgentInjectDomAccess(doc, owned);

  const send = async (body: Body): Promise<OneClickResult | null> => {
    try {
      const result: unknown = await chrome.runtime.sendMessage({ ...body, channel: ONE_CLICK_CHANNEL, documentId });
      return isOneClickResult(result) ? result : null;
    } catch { return null; }
  };
  const inline = async (body: Record<string, unknown>) => {
    try {
      const result: unknown = await chrome.runtime.sendMessage({ ...body, channel: INLINE_AUTOFILL_CHANNEL, documentId });
      return isInlineAutofillResult(result) && result.ok ? result : null;
    } catch { return null; }
  };

  const toast = new OneClickToast(doc, host, {
    signIn: account => void begin(account),
    unlock: () => { void inline({ type: 'inline/open-palladin' }); },
    stop: () => { const current = running; cancelRun(); if (current) void send({ type: 'stop', runId: current.run.runId }); presentedKey = ''; present(); },
    dismiss: () => { hidden = true; cancelRun(); toast.hide(); void send({ type: 'dismiss' }); },
    mute: () => { muted = true; hidden = true; toast.hide(); void send({ type: 'dismiss' }); void rememberMute(); },
  });

  async function rememberMute(): Promise<void> {
    try {
      const stored = (await chrome.storage.local.get(ONE_CLICK_MUTED_KEY))[ONE_CLICK_MUTED_KEY];
      await chrome.storage.local.set({ [ONE_CLICK_MUTED_KEY]: [...new Set([...parseMutedHosts(stored), host])].slice(-MAX_ONE_CLICK_MUTED) });
    } catch { /* The toast is already hidden for this tab. */ }
  }

  function cancelRun(): void { if (running) running.cancelled = true; running = null; pending = null; }

  function accounts(): OneClickAccount[] {
    entryByAccount.clear();
    const list: OneClickAccount[] = [];
    for (const entry of suggestions) {
      if (entry.username === '') continue;
      const id = `c:${entry.vaultId}:${entry.entryId}`;
      entryByAccount.set(id, entry);
      list.push({ id, name: entry.name, username: entry.username, vault: entry.vaultName,
        ...(entry.match === 'related' ? { host } : {}), ...(entry.iconDataUrl ? { icon: entry.iconDataUrl } : {}) });
    }
    for (const item of federated?.items ?? []) {
      const id = `p:${item.id}`;
      entryByAccount.set(id, item);
      list.push({ id, name: SIGN_IN_PROVIDER_NAMES[item.provider], username: item.account ?? item.label, vault: item.vaultLabel, provider: item.provider });
    }
    return list;
  }

  // --- Remembered login addresses: the worker holds them; the page can neither supply nor read one. ---
  let addressKnown = false, checkedLinks = '', linkChecks = 0;
  let addressLink: string | null = null;
  /** A visible link to the known login address is evidence of a signed-out page, also as an icon or in any language. */
  function linksToLogin(): boolean {
    if (!addressKnown) return false;
    const links = visibleSiteLinks(doc);
    if (addressLink !== null && links.includes(addressLink)) return true;
    const key = links.join();
    if (links.length === 0 || key === checkedLinks || linkChecks >= MAX_LINK_CHECKS) return false;
    checkedLinks = key; linkChecks++;
    void send({ type: 'links', links }).then(result => {
      if (stopped || result?.status !== 'link') return;
      addressLink = result.link;
      present();
    });
    return false;
  }

  let awaitsSignIn = false;
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let cleanSince: number | null = null;
  function confirmSignIn(): void {
    if (stopped || !awaitsSignIn || confirmTimer !== null) return;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      if (stopped || !awaitsSignIn) return;
      const proof = signInProof();
      if (proof === null) {
        cleanSince = null;
        // The end of loading changes no element, so the observer would not call this again.
        if (doc.readyState !== 'complete') confirmSignIn();
        return;
      }
      if (proof === 'no-step') {
        cleanSince ??= performance.now();
        if (performance.now() - cleanSince < SIGNED_IN_SETTLE_MS) { confirmSignIn(); return; }
      }
      awaitsSignIn = false;
      void send(proof === 'sign-out' ? { type: 'signed-in' } : { type: 'settled', links: visibleSiteLinks(doc) });
    }, SCAN_DELAY_MS);
  }
  /** A sign-out control proves the sign-in at once; a page without any sign-in step only after it settled. */
  function signInProof(): 'sign-out' | 'no-step' | null {
    if (observeSignInStep(doc, url()).kind !== 'none') return null;
    const { state } = observeSignedState(doc, false);
    if (state === 'signed-in') return 'sign-out';
    const loaded = doc.readyState === 'complete' && navigationStatus() >= 200 && navigationStatus() < 300;
    return !loaded || state === 'signed-out' || isRegistrationUrl(url()) || capturePageHasPasswordForm(doc) || capturePageHasError(doc)
      || codeFieldVisible() || captchaVisible() || linksToLogin() ? null : 'no-step';
  }

  const page = () => url().split('#')[0]!;
  let clickedPage: string | null = null, formPage: string | null = null;
  /** A form that only appears after a click on the same page, such as a dialog, has no address of its own. */
  function formHasAddress(): boolean { return formPage === page() || clickedPage !== page(); }
  function beforeClick(): void {
    if (clickedPage === page()) return;
    if (isCredential(observeSignInStep(doc, url()))) formPage = page();
    clickedPage = page();
  }
  function noteForm(step: SignInStep): void {
    if (muted || !isCredential(step) || !formHasAddress()) return;
    void send({ type: 'form', stage: step.kind }).then(result => {
      if (result?.status === 'granted') { awaitsSignIn = true; cleanSince = null; confirmSignIn(); }
    });
  }

  function schedule(): void {
    confirmSignIn();
    if (timer !== null || stopped || hidden || muted || running !== null || status === 'none') return;
    timer = setTimeout(() => { timer = null; present(); }, SCAN_DELAY_MS);
  }

  function signedOutStep(): SignInStep | null {
    if (isRegistrationUrl(url())) return null;
    const step = observeSignInStep(doc, url());
    const form = isCredential(step);
    if (form && step.kind !== 'password' && step.action === null) return null;
    const { state } = observeSignedState(doc, form);
    return state === 'signed-out' || (state === 'unknown' && linksToLogin()) ? step : null;
  }

  let listWanted = false;
  function present(): void {
    if (stopped || hidden || muted || running !== null || view.top !== view) return;
    if (listWanted) { if (signedOutStep() !== null) { listWanted = false; void refresh(); } return; }
    // One notice at a time: a pending save or confirmation keeps its place.
    if ([...doc.querySelectorAll('palladin-capture')].some(element => !toast.isOwnedSurface(element))) { toast.hide(); presentedKey = ''; return; }
    const step = signedOutStep();
    const list = status === 'ready' ? accounts() : [];
    if (step !== null && userIsTyping(step)) { shown = true; hidden = true; toast.hide(); return; }
    const sessionRequired = status === 'locked' || status === 'signed-out';
    if (step === null || (status === 'ready' && list.length === 0) || (sessionRequired && !isCredential(step))
      || status === 'unknown' || status === 'none') { toast.hide(); return; }
    const key = sessionRequired ? status : list.map(account => account.id).join();
    // One worker grant authorizes one presentation; once hidden it never returns on this page.
    if (sessionRequired && !(sessionNotice === 'granted' || (sessionNotice === 'spent' && toast.visible && key === presentedKey))) {
      toast.hide();
      if (sessionNotice === 'unknown') void claimSessionNotice();
      return;
    }
    shown = true;
    // The field menu stays closed for these states, so this toast is their only passive notice.
    if (toast.visible && key === presentedKey) return;
    presentedKey = key;
    if (status === 'locked' || status === 'signed-out') { sessionNotice = 'spent'; toast.showSessionRequired(status); return; }
    toast.showReady(list);
  }
  let presentedKey = '';
  let sessionNotice: 'unknown' | 'pending' | 'granted' | 'spent' | 'denied' = 'unknown';

  async function claimSessionNotice(): Promise<void> {
    sessionNotice = 'pending';
    sessionNotice = (await send({ type: 'session-notice' }))?.status === 'granted' ? 'granted' : 'denied';
    if (sessionNotice === 'granted') present();
  }


  async function refresh(): Promise<void> {
    if (stopped || muted) return;
    const resumed = await send({ type: 'resume' });
    if (stopped) return;
    addressKnown = resumed?.addressKnown === true;
    if (resumed?.awaitsSignIn) { awaitsSignIn = true; confirmSignIn(); }
    if (resumed?.status === 'hidden') { hidden = true; return; }
    if (resumed?.status === 'run') { void drive(resumed.run, accountFor(resumed.run)); return; }
    // Listing claims the tab's autofill context, which would cancel a sign-in child frame (Apple), so ask only when there is something to offer.
    listWanted = signedOutStep() === null;
    if (listWanted) return;
    const result = await inline({ type: 'inline/list' });
    if (stopped || result?.kind !== 'suggestions') return;
    suggestions = result.status === 'ready' ? result.entries : [];
    status = result.status === 'locked' || result.status === 'signed-out' ? result.status : result.status === 'ready' && (suggestions.length > 0 || federated !== null) ? 'ready' : 'none';
    presentedKey = '';
    present();
  }

  function accountFor(run: OneClickRun): OneClickAccount {
    return { id: `c:${run.vaultId}:${run.entryId}`, name: run.name, username: run.username, vault: '' };
  }

  async function begin(account: OneClickAccount): Promise<void> {
    const entry = entryByAccount.get(account.id);
    if (!entry || running !== null) return;
    if ('provider' in entry) {
      // Synchronous inside the trusted click, so a provider popup keeps its activation.
      const name = SIGN_IN_PROVIDER_NAMES[entry.provider];
      toast.showHandOff(account, federated?.choose(entry) === 'opened' ? 'oneClick.chooseProvider' : 'oneClick.noAction', name);
      return;
    }
    const result = await send({ type: 'start', vaultId: entry.vaultId, entryId: entry.entryId });
    if (stopped || result?.status !== 'run') { present(); return; }
    await drive(result.run, account);
  }

  const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

  async function drive(run: OneClickRun, account: OneClickAccount): Promise<void> {
    if (running !== null) return;
    const current = { run, account, cancelled: false };
    running = current;
    const alive = () => running === current && !current.cancelled && !stopped;
    let outcome: Outcome = 'continue';
    let previous: string | null = null;
    let deadline = performance.now() + ENTRY_WAIT_MS;
    let opened = run.opened, mayNavigate = !opened;
    const formDeadline = performance.now() + ADDRESS_FORM_WAIT_MS;
    try {
      while (alive() && outcome === 'continue') {
        const step = observeSignInStep(doc, url());
        const key = stepKey(step);
        if (key !== null && key === previous) {
          if (performance.now() >= deadline) outcome = 'check';
          else await wait(SETTLE_MS);
          continue;
        }
        if (isCredential(step) || step.kind === 'totp') {
          previous = key;
          outcome = await perform(step, current, alive);
          deadline = performance.now() + STEP_WAIT_MS;
          continue;
        }
        if (codeFieldVisible()) { outcome = 'oneClick.sms'; continue; }
        const signed = observeSignedState(doc, false);
        if (previous === null && opened && signed.state !== 'signed-in') {
          if (!pageMissing() && performance.now() < formDeadline) { await wait(SETTLE_MS); continue; }
          opened = false;
          if (step.kind === 'none') {
            if (captchaVisible()) { outcome = 'oneClick.captcha'; continue; }
            const reason = missReason(signed.state === 'signed-out');
            if (reason !== null) await send({ type: 'address-missed', runId: run.runId, reason });
          }
          if (signed.state !== 'signed-out' || signed.entry === null) outcome = 'oneClick.noAction';
          continue;
        }
        if (previous === null && mayNavigate && signed.state !== 'signed-in') {
          mayNavigate = false;
          if ((await send({ type: 'navigate', runId: run.runId }))?.status === 'granted') {
            toast.showProgress(account, 'oneClick.entry');
            previous = 'entry';
            deadline = performance.now() + STEP_WAIT_MS;
          }
          continue;
        }
        if (previous === null && signed.state === 'signed-out' && signed.entry !== null) {
          previous = 'entry';
          outcome = await openEntry(signed.entry, current, alive);
          deadline = performance.now() + STEP_WAIT_MS;
          continue;
        }
        if (signed.state === 'signed-in') { outcome = 'done'; continue; }
        // No further stage is not proof of success, so nothing is claimed.
        if (performance.now() >= deadline) outcome = previous === 'entry' ? 'oneClick.noAction' : 'done';
        else await wait(SETTLE_MS);
      }
    } catch { outcome = 'check'; }
    if (!alive()) return;
    running = null; pending = null;
    void send({ type: 'stop', runId: run.runId });
    hidden = true;
    if (outcome === 'done') { toast.hide(); void send({ type: 'dismiss' }); }
    else toast.showHandOff(account, outcome === 'check' || outcome === 'continue' ? undefined : outcome);
  }

  function navigationStatus(): number {
    const [entry] = view.performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
    return entry?.responseStatus ?? 0;
  }
  function pageMissing(): boolean { return [404, 410].includes(navigationStatus()); }
  function captchaVisible(): boolean {
    // No scope: only challenges and CAPTCHA frames matter here, not other custom controls.
    return hasLiveLoginObstacle(doc, doc.createElement('div'), dom);
  }
  /** Null when the address itself may be fine: an unknown answer, a server error, an access check or no network. */
  function missReason(offersSignIn: boolean): LoginAddressMiss | null {
    if (pageMissing()) return 'not-found';
    const status = navigationStatus();
    if (status < 200 || status > 299 || !view.navigator.onLine) return null;
    return offersSignIn ? 'signed-out' : 'no-form';
  }

  function stepKey(step: SignInStep): string | null {
    if (isCredential(step)) return `${step.kind}:${identity(step.target.username ?? step.target.password!)}`;
    return step.kind === 'totp' ? `totp:${identity(step.inputs[0]!)}` : null;
  }
  const identities = new WeakMap<Element, number>();
  let nextIdentity = 0;
  function identity(element: Element): number {
    if (!identities.has(element)) identities.set(element, ++nextIdentity);
    return identities.get(element)!;
  }

  async function grant(stage: OneClickStage, run: OneClickRun): Promise<boolean> {
    return (await send({ type: 'step', runId: run.runId, stage }))?.status === 'granted';
  }

  async function openEntry(entry: HTMLElement, current: { run: OneClickRun; account: OneClickAccount }, alive: () => boolean): Promise<Outcome> {
    toast.showProgress(current.account, 'oneClick.entry');
    if (!staysOnSite(entry)) return 'oneClick.noAction';
    // The page may retarget the control while the worker decides, so check again right before the click.
    if (!await grant('entry', current.run) || !alive() || !entry.isConnected || !staysOnSite(entry)) return 'oneClick.noAction';
    beforeClick();
    entry.click();
    return 'continue';
  }

  async function perform(step: SignInStep, current: { run: OneClickRun; account: OneClickAccount }, alive: () => boolean): Promise<Outcome> {
    const { run, account } = current;
    if (step.kind === 'totp') {
      toast.showProgress(account, 'oneClick.totp');
      if (!await grant('totp', run) || !alive()) return 'check';
      let binding: TotpBinding | null = null;
      // Passive autofill may write the same entry's code between binding and
      // delivery. Rebind once to the current values; never force a stale binding.
      for (let attempt = 0; attempt < 2; attempt++) {
        binding = bindTotpTarget(doc, step.inputs);
        if (!binding) return 'check';
        const id = generateNonce();
        pending = { id, kind: 'totp', inputs: step.inputs, binding };
        const filled = await inline({ type: 'inline/fill', intent: 'manual', purpose: 'totp', vaultId: run.vaultId, entryId: run.entryId, scope: run.match, loginTargetId: id });
        pending = null;
        if (!alive()) return 'continue';
        if (filled?.kind === 'fill' && filled.status === 'filled') break;
        if (attempt === 1) return 'oneClick.sms';
        await wait(SETTLE_MS);
      }
      if (binding === null) return 'check';
      const startUrl = url();
      // Many sites submit a complete code themselves; never submit it twice.
      await wait(700);
      if (!alive() || url() !== startUrl || !step.inputs.every(input => input.isConnected && isFillable(input))) return 'continue';
      const action = verificationActionFor(step.inputs[0]!, binding.scope as HTMLElement);
      if (action === null) return 'oneClick.noAction';
      if (!action.ready || !binding.current()) return 'continue';
      click(action.element, binding.scope);
      return 'continue';
    }
    if (!isCredential(step)) return 'check';
    if (hasLiveLoginObstacle(doc, step.target.form, dom)) return 'oneClick.captcha';
    toast.showProgress(account, step.kind === 'identifier' ? 'oneClick.identifier' : 'oneClick.password');
    if (!await grant(step.kind, run) || !alive()) return 'check';
    noteForm(step);
    const id = generateNonce();
    pending = { id, kind: 'credential', target: step.target };
    const filled = await inline({ type: 'inline/fill', intent: 'manual', vaultId: run.vaultId, entryId: run.entryId, scope: run.match, loginTargetId: id });
    pending = null;
    if (!alive()) return 'continue';
    if (filled?.kind !== 'fill' || filled.status !== 'filled') return 'check';
    if (step.needsUser) return 'oneClick.noAction';
    const submitted = await submitFilledLoginTarget(step.target, alive, () => {
      if (hasLiveLoginObstacle(doc, step.target.form, dom)) return false;
      const action = signInActionFor(step.target);
      return action !== null && action.ready && !owned(action.element) && click(action.element, step.target.form);
    });
    if (submitted === 'submitted') return 'continue';
    if (submitted === 'no-action' && alive()) void inline({ type: 'inline/submit-unavailable' });
    return hasLiveLoginObstacle(doc, step.target.form, dom) ? 'oneClick.captcha' : 'oneClick.noAction';
  }

  function click(action: HTMLElement, scope: Element): boolean {
    return staysOnSite(action) && clickWithGetGuard(action, scope, composedForm(action));
  }

  /** A link or a form submission must stay on this site, in this browsing context. */
  function staysOnSite(element: HTMLElement): boolean {
    const site = registrableDomain(host);
    const allowed = (raw: string, target: string) => {
      try {
        const destination = new URL(raw, doc.baseURI);
        return site !== null && destination.protocol === 'https:' && registrableDomain(destination.hostname) === site
          && ['', '_self', '_top'].includes(target);
      } catch { return false; }
    };
    if (element instanceof HTMLAnchorElement && element.hasAttribute('href') && !allowed(element.href, element.target)) return false;
    const form = composedForm(element);
    if (form === null) return true;
    const submitter = (element instanceof HTMLButtonElement || element instanceof HTMLInputElement) && element.type === 'submit' ? element : null;
    return allowed(submitter?.getAttribute('formaction') ?? form.getAttribute('action') ?? url(),
      submitter?.getAttribute('formtarget') ?? form.getAttribute('target') ?? '_self');
  }

  function codeFieldVisible(): boolean {
    return queryOpenElements<HTMLInputElement>(doc, 'input').some(input => isFillable(input) && hasOneTimeCodeHint(input));
  }

  // --- Missing-prompt signal: a trusted manual password submission on a page where nothing was offered. ---
  function manualSignIn(step: SignInStep = observeSignInStep(doc, url())): void {
    if (running !== null) return;
    noteForm(step);
    if (!missingReported && !shown && !hidden && !muted && status !== 'locked' && status !== 'signed-out') { missingReported = true; void send({ type: 'prompt-missing' }); }
    // The user signs in on their own; a reload after a rejected attempt must not offer it again.
    if (!hidden || shown) void send({ type: 'dismiss' });
    hidden = true;
    toast.hide();
  }
  function filledPassword(scope: Element | null): boolean {
    return scope !== null && queryOpenElements<HTMLInputElement>(scope, 'input[type="password"]').some(input =>
      input.value !== '' && isFillable(input) && !autocompleteTokens(input).includes('new-password'));
  }
  /** The first page of a sign-in that asks for the password later. */
  function noteIdentifier(isSubmitted: (step: CredentialStep) => boolean): void {
    const step = observeSignInStep(doc, url());
    if (step.kind === 'identifier' && step.target.username?.value && isSubmitted(step)) noteForm(step);
  }
  const submitted = (event: Event) => {
    if (event.isTrusted && event instanceof MouseEvent && running === null) beforeClick();
    if (!event.isTrusted || isRegistrationUrl(url()) || !(event.target instanceof Element)) return;
    if (event instanceof KeyboardEvent) {
      // An unrecognized form counts only through its trusted submit event.
      if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement) || event.target.type !== 'password'
        || !filledPassword(credentialScopeFor(event.target) ?? event.target.parentElement)) return;
      const step = observeSignInStep(doc, url());
      if (isCredential(step) && step.action !== null && step.target.password === event.target) manualSignIn(step);
      return;
    }
    const control = event.target.closest('button, input[type="submit"], [role="button"]');
    if (control !== null && running === null) noteIdentifier(step => step.action?.element === control);
    if (control !== null && !owned(control) && filledPassword(credentialScopeFor(control))) {
      const step = observeSignInStep(doc, url());
      // Only the recognized sign-in action counts; a visibility toggle or Cancel is not a submission.
      if (isCredential(step) && step.action?.element === control) manualSignIn(step);
    }
  };
  /** An unrecognized form counts only when it is actually submitted. */
  const formSubmitted = (event: Event) => {
    if (event.isTrusted && running === null) noteIdentifier(step => step.target.form === event.target);
    if (event.isTrusted && !isRegistrationUrl(url()) && event.target instanceof HTMLFormElement && filledPassword(event.target)) manualSignIn();
  };
  // Palladin's own writes are untrusted events; trusted ones are the user typing.
  const pageWritten = new WeakSet<EventTarget>();
  /** Typing may begin before this script runs, so a focused value is also evidence. */
  function userIsTyping(step: SignInStep): boolean {
    if (!isCredential(step)) return false;
    return [step.target.username, step.target.password].some(input => input !== null && input.value !== ''
      && (input.getRootNode() as Document | ShadowRoot).activeElement === input
      && !pageWritten.has(input) && !suggestions.some(entry => entry.username === input.value));
  }
  const typed = (event: Event) => {
    if (!event.isTrusted) { if (event.target) pageWritten.add(event.target); return; }
    if (event.target) pageWritten.delete(event.target);
    if (running !== null || hidden || !(event.target instanceof HTMLInputElement)) return;
    const step = observeSignInStep(doc, url());
    if (!isCredential(step) || (event.target !== step.target.username && event.target !== step.target.password)) return;
    if (signedOutStep() !== null) shown = true;
    hidden = true;
    toast.hide();
  };
  doc.addEventListener('input', typed, true);
  // Opening Palladin's own field menu means the user chose that path; the toast must not cover it.
  const otherSurfaceUsed = (event: Event) => {
    if (!event.isTrusted || running !== null || !event.composedPath().some(node => node instanceof Element && isOtherOwnedSurface(node))) return;
    hidden = true; toast.hide();
  };
  doc.addEventListener('pointerdown', otherSurfaceUsed, true);
  doc.addEventListener('click', submitted, true);
  doc.addEventListener('submit', formSubmitted, true);
  doc.addEventListener('keydown', submitted, true);

  const observer = new MutationObserver(schedule);
  observer.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'disabled'] });
  const applyPreferences = (value: unknown) => {
    const preferences = value === undefined ? DEFAULT_UI_PREFERENCES : parseUiPreferences(value);
    toast.setAppearance(resolveUiLocale(preferences.language, chrome.i18n.getUILanguage()), preferences.theme);
  };
  const applyMuted = (values: Record<string, unknown>) => {
    muted = values[ONE_CLICK_DISABLED_KEY] === true || parseMutedHosts(values[ONE_CLICK_MUTED_KEY]).includes(host);
    if (muted && running === null) toast.hide();
  };
  const storageChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local') return;
    if (UI_PREFERENCES_STORAGE_KEY in changes) applyPreferences(changes[UI_PREFERENCES_STORAGE_KEY]?.newValue);
    if (ONE_CLICK_DISABLED_KEY in changes || ONE_CLICK_MUTED_KEY in changes)
      void chrome.storage.local.get([ONE_CLICK_DISABLED_KEY, ONE_CLICK_MUTED_KEY]).then(values => {
        if (stopped) return;
        const wasMuted = muted;
        applyMuted(values);
        if (wasMuted && !muted && !hidden) return refresh();
      }).catch(() => undefined);
  };
  chrome.storage.onChanged.addListener(storageChanged);
  void chrome.storage.local.get([UI_PREFERENCES_STORAGE_KEY, ONE_CLICK_DISABLED_KEY, ONE_CLICK_MUTED_KEY]).then(values => {
    if (stopped) return;
    applyPreferences(values[UI_PREFERENCES_STORAGE_KEY]);
    applyMuted(values);
    return refresh();
  }).catch(() => undefined);

  return {
    isOwnedSurface: (element: Element) => toast.isOwnedSurface(element),
    performFillRequest(request: FillRequestMessage): FillOutcome | null {
      if (request.loginTargetId === null && request.fields.some(field => field.kind === 'password')) popupFilled = true;
      const current = pending;
      if (current === null || request.loginTargetId !== current.id) return null;
      pending = null;
      if (request.intent !== 'manual') return { ok: false, reason: 'target-changed' };
      if (current.kind === 'credential') return performBoundFill(doc, request, url(), documentId, current.target);
      const otp = request.fields.find(field => field.kind === 'totp');
      if (!otp || typeof otp.expiresAt !== 'number' || typeof otp.username !== 'string' || request.documentId !== documentId
        || doc.location.origin !== request.expectedOrigin || request.expectedDomain === null || !matchesTab(url(), request.expectedDomain)
        || !current.binding.current()) return { ok: false, reason: 'target-changed' };
      return fillTotp(doc, current.inputs, otp.value, otp.expiresAt, otp.username, true, current.binding, () => !stopped && running !== null)
        ? { ok: true } : { ok: false, reason: 'target-changed' };
    },
    /** A popup fill without any offered toast is strong evidence of a missed page. */
    popupFillCompleted(outcome: FillOutcome): void { if (popupFilled && outcome.ok) manualSignIn(); popupFilled = false; },
    takeSuggestions(items: readonly SignInSuggestion[], choose: (item: SignInSuggestion) => 'opened' | 'manual'): boolean {
      if (stopped || hidden || muted || items.length === 0) return false;
      federated = { items, choose };
      if (status === 'none' || status === 'unknown') status = 'ready';
      presentedKey = '';
      present();
      return toast.visible;
    },
    sessionChanged(unlocked: boolean): void {
      if (!unlocked) { cancelRun(); suggestions = []; federated = null; toast.hide(); }
      status = 'unknown';
      void refresh();
    },
    vaultChanged(): void { if (running === null) void refresh(); },
    stop(): void {
      stopped = true; cancelRun();
      if (timer !== null) clearTimeout(timer);
      if (confirmTimer !== null) clearTimeout(confirmTimer);
      observer.disconnect();
      doc.removeEventListener('input', typed, true);
      doc.removeEventListener('pointerdown', otherSurfaceUsed, true);
      doc.removeEventListener('click', submitted, true);
      doc.removeEventListener('submit', formSubmitted, true);
      doc.removeEventListener('keydown', submitted, true);
      chrome.storage.onChanged.removeListener(storageChanged);
      toast.hide();
    },
  };
}

function isCredential(step: SignInStep): step is Extract<SignInStep, { target: LoginTarget }> {
  return step.kind === 'identifier' || step.kind === 'password' || step.kind === 'login';
}
