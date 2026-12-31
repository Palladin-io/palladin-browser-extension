/** Isolated-world user fills. Inline targets use the same credential analysis as
 * native live login; popup/generator/card fills preserve their existing contract.
 * The worker authorizes delivery. This module rechecks the live DOM binding. */

import { rememberAutomaticFill, discardAutomaticFillProvenance } from './automatic-fill-provenance';
import type { FillField, FillOutcome, FillRequestMessage } from "@shared/messaging";
import { matchesTab } from "@shared/security/domain";

type TextLikeInput = HTMLInputElement;
type FillControl = HTMLInputElement | HTMLTextAreaElement;

import { isFillable, isCurrentLoginTarget, loginTargetFor, type LoginTarget } from './credential-form-analysis';
import { credentialScopeFor, hasLoginActionLabel, isVisibleScopeHint } from './login-controls';
import { hasPaymentAutocomplete } from './form-semantics';
import { untargetedIbanField } from './iban-target';
import { composedForm, composedParent, queryOpenElements } from './open-dom';
export { isFillable, isCurrentLoginTarget, loginTargetFor, type LoginTarget } from './credential-form-analysis';

const USERNAME_TYPES = new Set(["text", "email", "tel", ""]);
const CARD_AUTOCOMPLETE_KIND: Readonly<Record<string, FillField["kind"]>> = {
  "cc-name": "cardholder",
  "cc-number": "card-number",
  "cc-csc": "card-cvv",
  "cc-exp-month": "card-expiry-month",
  "cc-exp-year": "card-expiry-year",
  "cc-exp": "card-expiry",
};

function firstFillablePassword(doc: Document): HTMLInputElement | null {
  for (const input of doc.querySelectorAll<HTMLInputElement>("input[type=password]")) {
    if (isFillable(input) && !hasPaymentAutocomplete(input)) return input;
  }
  return null;
}

/**
 * The nearest fillable text/email/tel field associated with the password's form.
 * Prefer the last matching field before the password, then the first one after
 * it so discovery and fill accept the same form-associated control topologies.
 */
function usernameFieldFor(
  doc: Document,
  password: HTMLInputElement,
): TextLikeInput | null {
  const candidates = password.form === null
    ? Array.from(doc.querySelectorAll<HTMLInputElement>("input"))
    : Array.from(password.form.elements).filter(
        (control): control is HTMLInputElement => control instanceof HTMLInputElement,
      );
  let previous: TextLikeInput | null = null;
  let following: TextLikeInput | null = null;
  let reachedPassword = false;
  for (const input of candidates) {
    if (input === password) {
      reachedPassword = true;
      continue;
    }
    const type = input.getAttribute("type")?.toLowerCase() ?? "";
    if (!USERNAME_TYPES.has(type) || !isFillable(input)) continue;
    if (!reachedPassword) previous = input;
    else if (following === null) following = input;
  }
  return previous ?? (password.form === null ? null : following);
}

/** Set a controlled input's value so React/Vue-style frameworks observe the change. */
export function setFieldValue(input: FillControl, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype,
    "value",
  )?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
}

/**
 * Perform the fill against `doc`. Returns `{ ok: false, reason: "no-form" }`
 * when there is no fillable password field — the popup surfaces that as "No
 * login form found". A username value is written only when a matching field is
 * found; a lone password still fills.
 */
export function performFill(doc: Document, fields: readonly FillField[]): FillOutcome {
  const generated = fields.find((field) => field.kind === "generated");
  if (generated) {
    const active = doc.activeElement;
    const target = active instanceof HTMLInputElement && isFillable(active)
      ? active
      : firstFillablePassword(doc);
    if (!target) return { ok: false, reason: "no-form" };
    setFieldValue(target, generated.value);
    return { ok: true };
  }

  const iban = fields.find((field) => field.kind === "iban");
  if (iban) {
    const target = untargetedIbanField(doc);
    if (!target) return { ok: false, reason: "no-form" };
    setFieldValue(target, iban.value);
    return { ok: true };
  }

  const cardFields = fields.filter((field) => field.kind.startsWith("card-")
    || field.kind === "cardholder"
    || field.kind === "billing-address");
  if (cardFields.length > 0) return performCardFill(doc, cardFields);

  if (doc.location.origin === 'https://tomojdom.pl') {
    for (const input of doc.querySelectorAll<HTMLInputElement>('input')) {
      const target = loginTargetFor(input);
      if (target !== null) return performLoginTargetFill(target, fields, 'manual');
    }
    return { ok: false, reason: 'no-form' };
  }

  let password: HTMLInputElement | undefined;
  for (const input of queryOpenElements<HTMLInputElement>(doc, 'input')) {
    if (!isFillable(input)) continue;
    if (input.type === 'password' && !hasPaymentAutocomplete(input) && (input.form !== null || isManualPasswordOnlyStep(input))) {
      password = input;
      break;
    }
    if (composedForm(input) !== null) continue;
    const target = loginTargetFor(input);
    if (target !== null) return performLoginTargetFill(target, fields, 'manual');
  }
  if (!password) return { ok: false, reason: "no-form" };

  const username = password.form === null ? null : usernameFieldFor(doc, password);
  for (const field of fields) {
    if (field.kind === "password") setFieldValue(password, field.value);
    else if (field.kind === "username" && username) setFieldValue(username, field.value);
  }
  return { ok: true };
}

/** The explicit popup may fill an isolated password stage without interpreting
 * unrelated top-level navigation controls as account identifiers. */
function isManualPasswordOnlyStep(password: HTMLInputElement): boolean {
  if (password.hasAttribute('form') || composedForm(password) !== null) return false;
  let scope: Element = composedParent(password) ?? password;
  while (scope !== password.ownerDocument.body) {
    const parent = composedParent(scope);
    if (parent === null || parent === password.ownerDocument.body) break;
    scope = parent;
  }
  const controls = queryOpenElements<HTMLInputElement>(scope, 'input').filter(input => isFillable(input)
    && !['submit', 'button', 'reset', 'checkbox', 'radio'].includes(input.type));
  return controls.length === 1 && controls[0] === password;
}

/** Fill only the exact login pair captured by inline discovery. */
export function performLoginTargetFill(
  target: LoginTarget,
  fields: readonly FillField[],
  intent: "automatic" | "manual" = "automatic",
): FillOutcome {
  const controls = fields.flatMap(field => field.kind === "username" && target.username !== null
    ? [{ input: target.username, value: field.value }]
    : field.kind === "password" && target.password !== null ? [{ input: target.password, value: field.value }] : []);
  const deferredPassword = intent === 'automatic' && target.password === null && target.username?.value === ''
    && target.sourceDocument.location.origin === 'https://tomojdom.pl'
    ? target.form.querySelector<HTMLInputElement>('input[type="password"][autocomplete="current-password"]') : null;
  const deferredParent = deferredPassword?.parentElement ?? null;
  const initialUrl = target.sourceDocument.location.href;
  const initial = new Map([target.username, target.password].filter((input): input is HTMLInputElement => input !== null)
    .map(input => [input, input.value] as const));
  const expected = (input: HTMLInputElement) => controls.find(control => control.input === input)?.value;
  const expectedAccount = fields.find(field => field.kind === 'username')?.value;
  const accountMatches = () => target.accountIdentity === undefined
    || (expectedAccount !== undefined && target.accountIdentity.value === expectedAccount);
  const completed: typeof controls = [];
  const compatible = () => isCurrentLoginTarget(target) && accountMatches()
    && [target.username, target.password].every(input => {
      if (input === null) return true;
      const done = completed.find(control => control.input === input);
      if (done !== undefined) return input.value === done.value;
      if (intent === 'manual') return input.value === initial.get(input)
        && (expected(input) !== undefined || input.value === '');
      return input.value === '' || input.value === expected(input);
    });
  discardLoginTargetFill(target);
  if (controls.length === 0 || !compatible()) return { ok: false, reason: "no-form" };
  for (const control of controls) {
    if (!compatible() || completed.some(done => done.input.value !== done.value)) {
      return { ok: false, reason: "no-form" };
    }
    // Preserve matching values without replaying framework input/change handlers.
    if (control.input.value !== control.value) setFieldValue(control.input, control.value);
    completed.push(control);
  }
  if (!completed.every(control => control.input.value === control.value)) {
    return { ok: false, reason: "no-form" };
  }
  if (!compatible()) {
    // Tomojdom reveals the pre-existing password during the identifier input event.
    // Acknowledge only that completed write; the new stage needs its own bound fill.
    const next = deferredPassword === null ? null : loginTargetFor(deferredPassword);
    if (controls.length !== 1 || controls[0]!.input !== target.username
      || deferredPassword === null || deferredParent === null || deferredPassword.parentElement !== deferredParent
      || next === null || !isCurrentLoginTarget(next)
      || next.sourceDocument !== target.sourceDocument || next.form !== target.form
      || target.sourceDocument.location.href !== initialUrl
      || next.accountIdentity !== target.username || target.username?.value !== expectedAccount
      || next.password !== deferredPassword || deferredPassword.value !== '') {
      return { ok: false, reason: "no-form" };
    }
    return { ok: true };
  }
  rememberFill(target);
  return { ok: true };
}

interface FillReceipt {
  readonly snapshot: string;
  readonly url: string;
  readonly expiresAt: number;
  readonly timer: ReturnType<typeof setTimeout>;
}
const fillReceipts = new WeakMap<LoginTarget, FillReceipt>();
const FILL_RECEIPT_TTL_MS = 5_000;
const SUBMIT_ENABLE_WAIT_MS = 1_500;
const SUBMIT_RETRY_MS = 25;

function targetValues(target: LoginTarget): string {
  return JSON.stringify([
    target.username?.value ?? null,
    target.password?.value ?? null,
    target.accountIdentity?.value ?? null,
  ]);
}
export function discardLoginTargetFill(target: LoginTarget): void {
  const receipt = fillReceipts.get(target);
  if (receipt) clearTimeout(receipt.timer);
  fillReceipts.delete(target);
}
function rememberFill(target: LoginTarget): void {
  const timer = setTimeout(() => fillReceipts.delete(target), FILL_RECEIPT_TTL_MS);
  fillReceipts.set(target, { snapshot: targetValues(target), url: target.form.ownerDocument.location.href,
    expiresAt: performance.now() + FILL_RECEIPT_TTL_MS, timer });
}
/** One-use local receipt from the actual approved DOM write, never a worker-reply snapshot. */
/** `no-action` means the filled target stayed intact but had no unique enabled login action. */
export type FilledSubmitOutcome = 'submitted' | 'no-action' | 'stale';

export async function submitFilledLoginTarget(target: LoginTarget, stillCurrent: () => boolean,
  submit: () => boolean = () => submitLoginForm((target.username ?? target.password)!, target)): Promise<FilledSubmitOutcome> {
  const receipt = fillReceipts.get(target);
  discardLoginTargetFill(target);
  if (!receipt) return 'stale';
  const anchor = target.username ?? target.password;
  if (anchor === null) return 'stale';
  // Apple enables its native Continue tens of milliseconds after the identifier
  // input. Every attempt rebinds the same document, controls and filled values.
  const deadline = Math.min(receipt.expiresAt, performance.now() + SUBMIT_ENABLE_WAIT_MS);
  do {
    await new Promise<void>(resolve => setTimeout(resolve, SUBMIT_RETRY_MS));
    if (performance.now() >= receipt.expiresAt || !stillCurrent()
      || target.form.ownerDocument.location.href !== receipt.url
      || !isCurrentLoginTarget(target) || targetValues(target) !== receipt.snapshot) return 'stale';
    if (submit()) return 'submitted';
  } while (performance.now() < deadline);
  return 'no-action';
}

/** Final isolated-world binding check immediately before any DOM write. */
export function performBoundFill(
  doc: Document,
  message: FillRequestMessage,
  currentUrl: string,
  currentDocumentId: string,
  loginTarget: LoginTarget | null = null,
  beforeUntargetedManualFill?: () => void,
): FillOutcome {
  if (currentDocumentId !== message.documentId
    || (loginTarget !== null && loginTarget.sourceDocument !== doc)) {
    return { ok: false, reason: "target-changed" };
  }
  try {
    const current = new URL(currentUrl);
    if (current.protocol !== "https:" || current.origin !== message.expectedOrigin) {
      return { ok: false, reason: "target-changed" };
    }
  } catch {
    return { ok: false, reason: "target-changed" };
  }
  if (message.expectedDomain !== null && !matchesTab(currentUrl, message.expectedDomain)) {
    return { ok: false, reason: "target-changed" };
  }
  // Popup credential fills omit intent; that field belongs to inline targets only.
  if (message.loginTargetId === null
    && message.fields.some(field => field.kind === 'username' || field.kind === 'password')) {
    beforeUntargetedManualFill?.();
  }
  const automaticEmpty = loginTarget !== null && [loginTarget.username, loginTarget.password]
    .every(input => input === null || input.value === '');
  if (loginTarget && message.intent === 'manual') discardAutomaticFillProvenance(loginTarget);
  const outcome = message.loginTargetId === null
    ? performFill(doc, message.fields)
    : loginTarget === null
      ? { ok: false as const, reason: "no-form" as const }
      : performLoginTargetFill(loginTarget, message.fields, message.intent);
  if (outcome.ok && loginTarget && automaticEmpty && message.intent === 'automatic' && message.automaticFillSessionId) {
    rememberAutomaticFill(loginTarget, currentDocumentId, currentUrl, message.automaticFillSessionId);
  }
  if (!outcome.ok || !message.submit) return outcome;

  const password = message.loginTargetId === null
    ? firstFillablePassword(doc)
    : loginTarget?.username ?? loginTarget?.password ?? null;
  if (password === null || !submitLoginForm(password, loginTarget ?? undefined)) {
    return { ok: false, reason: "no-form" };
  }
  return { ok: true };
}

/** Dispatch the exact native action, not proof of authentication or navigation.
 * Native click preserves framework click handlers and browser form validation.
 * Never synthesize a bare form submission when no unambiguous action exists.
 */
export function submitLoginForm(input: HTMLInputElement, target?: LoginTarget): boolean {
  if (!input.isConnected || (target !== undefined && (!isCurrentLoginTarget(target)
    || (input !== target.username && input !== target.password)))) return false;
  const scope = target?.form ?? input.form;
  if (scope === null) return false;
  const nativeForm = scope instanceof HTMLFormElement ? scope : null;
  const candidates = new Set<Element>(queryOpenElements(scope, 'button, input[type="submit"], input[type="button"]'));
  // Include controls explicitly associated with this form outside its subtree.
  if (nativeForm !== null) for (const control of Array.from(nativeForm.elements)) candidates.add(control);
  const actions = Array.from(candidates).filter((action): action is HTMLButtonElement | HTMLInputElement =>
    (action instanceof HTMLButtonElement || action instanceof HTMLInputElement)
    && (action.type === 'submit' || action.type === 'button')
    && !action.matches(':disabled, [aria-disabled="true"]') && isVisibleScopeHint(action)
    // Tomojdom binds both stages to the outer panel; submit only the button in
    // the observed password block, never another action elsewhere in the panel.
    && (target?.accountIdentity !== undefined && target.password !== null
      && scope.ownerDocument.location.origin === 'https://tomojdom.pl'
      ? action.form === null && action.parentElement === target.password.parentElement
        && action.matches('button.btn.btn-block.btn-primary')
      : ownsFilledControl(credentialScopeFor(action), scope, input)));
  const submits = nativeForm === null ? [] : actions.filter(action => action.type === 'submit');
  const eligible = submits.length > 0 ? submits : actions.filter(hasLoginActionLabel);
  if (eligible.length !== 1) return false;
  return clickWithGetGuard(eligible[0]!, scope, nativeForm);
}

export function clickWithGetGuard(action: HTMLElement, scope: Element, nativeForm: HTMLFormElement | null): boolean {
  // Run after existing framework submit handlers, which may respect prior
  // cancellation. Cancel a normally propagating browser-default GET; omitted or
  // invalid method means GET. A page can stop propagation or read filled values:
  // this is a one-click default-navigation guard, not an origin-script sandbox.
  const guardGet = (event: Event) => {
    if (nativeForm === null || event.target !== nativeForm) return;
    const submitter = (event as SubmitEvent).submitter;
    const override = submitter?.getAttribute('formmethod');
    const method = (override ?? nativeForm.getAttribute('method') ?? 'get').toLowerCase();
    if (method !== 'post' && method !== 'dialog') event.preventDefault();
  };
  const eventRoot = scope.getRootNode();
  eventRoot.addEventListener('submit', guardGet);
  try { action.click(); return true; }
  catch { return false; }
  finally { eventRoot.removeEventListener('submit', guardGet); }
}

// Site detectors (Apple) may bind an outer widget while the action's nearest
// credential scope is an inner wrapper; accept it only if it owns the filled field.
function ownsFilledControl(actionScope: Element | null, scope: Element, input: HTMLInputElement): boolean {
  return actionScope === scope
    || (actionScope !== null && scope.contains(actionScope) && actionScope.contains(input));
}

function performCardFill(doc: Document, fields: readonly FillField[]): FillOutcome {
  const values = new Map(fields.map((field) => [field.kind, field.value]));
  const filledKinds = new Set<FillField["kind"]>();
  for (const input of doc.querySelectorAll<FillControl>("input[autocomplete], textarea[autocomplete]")) {
    if (!isFillable(input)) continue;
    const tokens = (input.getAttribute("autocomplete") ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const fieldName = tokens.at(-1) ?? "";
    let kind = CARD_AUTOCOMPLETE_KIND[fieldName];
    if ((fieldName === "street-address" || fieldName === "address-line1")
      && tokens.includes("billing")) {
      kind = "billing-address";
    }
    // Only standard autocomplete tokens select card fields; custom labels are not authority.
    if (kind === undefined || filledKinds.has(kind)) continue;
    const value = values.get(kind);
    if (value === undefined || value.length === 0) continue;
    setFieldValue(input, value);
    filledKinds.add(kind);
  }
  return filledKinds.size > 0 ? { ok: true } : { ok: false, reason: "no-form" };
}
