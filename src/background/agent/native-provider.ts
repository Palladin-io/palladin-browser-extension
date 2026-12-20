import { AGENT_CAPTURE_CHANNEL, parseAgentCaptureRequest, isAgentCaptureOutcome, wipeCaptureOutcome, type AgentCaptureMessage, type AgentCaptureOutcome, type AgentCaptureResult } from '@shared/messaging/agent-capture';
import type { TargetProbeOutcome } from './target-probe';
import { agentPasskeyAnswer, agentPasskeyArm, type AgentPasskeyAnsweredResult, type AgentPasskeyRequestResult } from '@shared/messaging/agent-passkey';
import type { AgentPasskeyAssertion, AgentPasskeyRequest } from '../passkey/requests';
import { beginDeferredSubmit, commitDeferredSubmit, cancelPendingDeferred, type PendingDeferredSubmit } from './native-deferred';
import { parseDeferredSubmit, parseDeferredCancel, type DeferredFillMessage, type DeferredCommitMessage, type DeferredFillOutcome, type SubmitReady } from '@shared/messaging/agent-deferred';
import { sameLiveForm } from '@shared/messaging/agent-live';
import type { LiveLoginProbe, LiveContinuation } from '@shared/messaging/agent-live';
import { bindLiveChain, advanceLiveChain, type LiveChain } from './native-live';
import {
  AGENT_INJECT_PROTOCOL,
  parseAgentInjectionRequest,
  type AgentInjectForm,
  parseAgentPrepareRequest,
  valuesForAgentInjectStep,
  type AgentInjectFailure,
  type AgentInjectFieldValue,
  type AgentInjectFormStep,
  type AgentInjectStepOutcome,
  type AgentInjectTransitionOutcome,
  type AgentInjectWaitFor,
} from "@shared/messaging";
import { isSecurePage, matchesAgentInjectionTarget } from "@shared/security/domain";
export const NATIVE_HOST_NAME = "io.palladin";

const TRANSITION_POLL_MS = 100;
const DEFAULT_TRANSITION_TIMEOUT_MS = 20_000;
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,256}$/;

export interface AgentPage {
  readonly url: string;
  readonly documentId: string;
}

export interface AgentTabState {
  readonly id: number;
  /** Null only while the top-frame isolated world is unavailable during navigation. */
  readonly page: AgentPage | null;
}

export interface PreparedFrame {
  readonly page: AgentTabState;
  readonly form: AgentInjectForm;
  readonly deps: AgentFillDeps;
}

export interface AgentFillDeps {
  captureFields?(tabId: number, message: AgentCaptureMessage): Promise<AgentCaptureOutcome | null>;
  probeTarget?(tabId: number, targetUrl: string): Promise<TargetProbeOutcome>;
  prepareFrame?(top: AgentTabState, isActive: () => boolean): Promise<PreparedFrame | null>;
  currentAutomaticFillSession?(): string | null;
  fillDeferred?(tabId: number, message: DeferredFillMessage): Promise<DeferredFillOutcome | null>;
  commitDeferred?(tabId: number, message: DeferredCommitMessage): Promise<AgentInjectStepOutcome | null>;
  cancelDeferred?(tabId: number, pendingId: string): Promise<void>;
  probeLiveLogin?(tabId: number, documentId: string, targetUrl: string): Promise<LiveLoginProbe | null>;
  inspectLiveLogin?(tabId: number, documentId: string, targetUrl: string): Promise<AgentInjectForm | null>;
  getActivePage(): Promise<AgentTabState | null>;
  getPageById(tabId: number): Promise<AgentTabState | null>;
  sendStep(
    tabId: number,
    expectedDomain: string,
    documentId: string,
    step: AgentInjectFormStep,
    values: readonly AgentInjectFieldValue[],
    requireExistingUsername?: boolean,
  ): Promise<AgentInjectStepOutcome | null>;
  probeTransition(
    tabId: number,
    expectedDomain: string,
    selector: string,
  ): Promise<AgentInjectTransitionOutcome | null>;
  readonly wait?: (milliseconds: number) => Promise<void>;
  armPasskey?(tabId: number, documentId: string, rpId: string): { readonly request: Promise<AgentPasskeyRequest>; disarm(): void };
  answerPasskey?(tabId: number, requestId: string, assertion: AgentPasskeyAssertion | null): Promise<boolean>;
}

export interface PreparedAgentPage {
  readonly captureTargetUrl?: string;
  readonly requireExistingUsername?: boolean;
  readonly liveOrigin?: string;
  readonly liveExpiresAt?: number;
  readonly liveForm?: AgentInjectForm;
  readonly tabId: number;
  readonly documentId: string;
}

export interface AgentProviderSession {
  boundDeps?: AgentFillDeps;
  pendingSubmit?: PendingDeferredSubmit | null;
  deferredCancellation?: Promise<void>;
  liveChain?: LiveChain | null;
  prepared: PreparedAgentPage | null;
  /** One armed Agent passkey sign-in: the page request it received awaits the runtime's answer. */
  passkey?: { readonly tabId: number; readonly transactionId: string; requestId?: string; disarm(): void } | null;
}

export interface TransactionReplayGuard {
  consume(transactionId: string): Promise<boolean>;
}

export type AgentInjectionOutcome =
  | "submit-ready"
  | "injected"
  | "rejected"
  | AgentInjectFailure;

export interface AgentInjectionResult {
  readonly submitReady?: SubmitReady;
  readonly continuation?: LiveContinuation;
  readonly protocol: typeof AGENT_INJECT_PROTOCOL;
  readonly type: "inject.result";
  readonly transactionId: string | null;
  readonly outcome: AgentInjectionOutcome;
}

export interface AgentPrepareResult {
  readonly liveForm?: AgentInjectForm;
  readonly protocol: typeof AGENT_INJECT_PROTOCOL;
  readonly type: "prepare.result";
  readonly nonce: string | null;
  readonly currentUrl: string | null;
  readonly outcome: "ready"
    | "provider-unavailable"
    | "target-tab-unavailable"
    | "target-tab-busy"
    | "target-url-mismatch"
    | "invalid-request";
}

/**
 * Handles one prepare/inject operation. The operation router owns tab reservations;
 * legacy native connections retain one serial session for compatibility.
 */
export async function handleNativeAgentMessage(
  deps: AgentFillDeps,
  replay: TransactionReplayGuard,
  session: AgentProviderSession,
  raw: unknown,
): Promise<AgentInjectionResult | AgentPrepareResult | AgentCaptureResult | AgentPasskeyRequestResult | AgentPasskeyAnsweredResult> {
  const rootDeps = deps;
  const prepare = parseAgentPrepareRequest(raw);
  deps = session.boundDeps ?? deps;
  const commit = parseDeferredSubmit(raw);
  if (commit) return commitDeferredSubmit(deps, replay, session, commit);
  const cancel = parseDeferredCancel(raw);
  if (cancel) {
    if (session.pendingSubmit?.pendingId === cancel.pendingId && session.pendingSubmit.preparedTransactionId === cancel.preparedTransactionId) cancelPendingDeferred(deps, session);
    return result(cancel.transactionId, 'rejected');
  }
  cancelPendingDeferred(deps, session);
  if (prepare !== null) {
    delete session.boundDeps;
    deps = rootDeps;
    session.liveChain = null;
    const tab = prepare.targetTabId === undefined
      ? await deps.getActivePage()
      : await deps.getPageById(prepare.targetTabId);
    if (tab?.page === null || tab === null) {
      session.prepared = null;
      return prepareResult(
        prepare.nonce,
        null,
        prepare.targetTabId === undefined ? "provider-unavailable" : "target-tab-unavailable",
      );
    }
    if (prepare.targetUrl !== undefined && tab.page.url !== prepare.targetUrl) {
      session.prepared = null;
      return prepareResult(prepare.nonce, null, "target-url-mismatch");
    }
    if (prepare.liveDetection === true) {
      let form = await deps.inspectLiveLogin?.(tab.id, tab.page.documentId, tab.page.url);
      const frame = !form ? await rootDeps.prepareFrame?.(tab, () => true) : null;
      const target = frame?.page ?? tab;
      if (frame) form = frame.form;
      const after = await deps.getPageById(tab.id);
      if (!form || !target.page || target.id !== tab.id || !after?.page || after.id !== tab.id || after.page.documentId !== tab.page.documentId || after.page.url !== tab.page.url) {
        session.prepared = null;
        return prepareResult(prepare.nonce, null, 'provider-unavailable');
      }
      if (frame) session.boundDeps = frame.deps;
      session.prepared = { tabId: target.id, documentId: target.page.documentId, liveForm: form, liveOrigin: new URL(target.page.url).origin };
      // currentUrl is the credential document, not necessarily the outer tab.
      // The native runtime verifies it against the authenticated Entry host.
      return { ...prepareResult(prepare.nonce, target.page.url, 'ready'), liveForm: form };
    }
    session.prepared = { tabId: tab.id, documentId: tab.page.documentId, ...(prepare.targetTabId !== undefined && prepare.liveDetection === false ? { captureTargetUrl: prepare.targetUrl } : {}) };
    return prepareResult(prepare.nonce, tab.page.url, "ready");
  }

  if (typeof raw === 'object' && raw !== null && 'type' in raw && (raw.type === 'passkey.arm' || raw.type === 'passkey.answer')) {
    const prepared = session.prepared;
    session.prepared = null;
    return raw.type === 'passkey.arm' ? armPasskey(deps, replay, session, prepared, raw) : answerPasskey(deps, session, raw);
  }
  const prepared = session.prepared;
  const priorChain = session.liveChain;
  session.liveChain = null;
  session.prepared = null;
  if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'capture') {
    const request = parseAgentCaptureRequest(raw);
    const base = { protocol: AGENT_INJECT_PROTOCOL, type: 'capture.result' as const, transactionId: safeTransactionId(raw) };
    if (!request) return { ...base, outcome: 'rejected' };
    if (!prepared) return { ...base, outcome: 'provider-unavailable' };
    if (prepared.captureTargetUrl !== request.targetUrl || session.boundDeps || !(await replay.consume(request.transactionId))) return { ...base, outcome: 'rejected' };
    let captured: AgentCaptureOutcome | null = null;
    let success = false;
    try {
      const matches = (tab: AgentTabState | null) => tab?.id === prepared.tabId && tab.page?.url === request.targetUrl && tab.page.documentId === prepared.documentId;
      if (!matches(await deps.getPageById(prepared.tabId))) return { ...base, outcome: 'rejected' };
      captured = await deps.captureFields?.(prepared.tabId, { channel: AGENT_CAPTURE_CHANNEL, documentId: prepared.documentId, targetUrl: request.targetUrl, fields: request.fields }) ?? null;
      if (!captured) return { ...base, outcome: 'provider-unavailable' };
      if (!isAgentCaptureOutcome(captured) || !matches(await deps.getPageById(prepared.tabId))) return { ...base, outcome: 'rejected' };
      if (captured.outcome === 'captured' && (captured.values.length !== request.fields.length || captured.values.some((field, index) => field.entryFieldId !== request.fields[index].entryFieldId))) return { ...base, outcome: 'rejected' };
      success = true;
      return { ...base, ...captured };
    } catch { return { ...base, outcome: 'provider-unavailable' }; }
    finally { if (!success) wipeCaptureOutcome(captured); }
  }
  const request = parseAgentInjectionRequest(raw);
  if (request === null) {
    wipeAgentMessageValues(raw);
    return result(safeTransactionId(raw), "rejected");
  }
  if (prepared === null) {
    wipeValues(request.values);
    return result(request.transactionId, "provider-unavailable");
  }
  const usesLiveRefs = request.form.steps.some(step => step.fields.some(field => field.selector.startsWith('palladin-live:')));
  if ((prepared.liveForm && !sameLiveForm(prepared.liveForm, request.form))
    || (usesLiveRefs && !prepared.liveForm)) {
    wipeValues(request.values);
    return result(request.transactionId, 'rejected');
  }
  if (request.form.version === 2) {
    const chain = request.continueLive === true ? bindLiveChain(prepared, priorChain, request) : null;
    if (!chain) { wipeValues(request.values); return result(request.transactionId, 'rejected'); }
    return beginDeferredSubmit(deps, replay, session, prepared, chain, request);
  }
  if (request.continueLive === true) {
    const chain = bindLiveChain(prepared, priorChain, request);
    if (!chain) { wipeValues(request.values); return result(request.transactionId, 'rejected'); }
    const injected = await handleAgentInjection(deps, replay, { ...prepared, liveExpiresAt: chain.expiresAt }, request);
    if (injected.outcome !== 'injected') return injected;
    return { ...injected, continuation: await advanceLiveChain(deps, session, chain, request) };
  }
  if (priorChain) { wipeValues(request.values); return result(request.transactionId, 'rejected'); }
  return handleAgentInjection(deps, replay, prepared, request);
}

/** Pure orchestration after the native host has authenticated and correlated the provider frame. */
export async function handleAgentInjection(
  deps: AgentFillDeps,
  replay: TransactionReplayGuard,
  prepared: PreparedAgentPage,
  request: NonNullable<ReturnType<typeof parseAgentInjectionRequest>>,
): Promise<AgentInjectionResult> {
  try {
    if (!(await replay.consume(request.transactionId))) {
      return result(request.transactionId, "rejected");
    }
    let current = await deps.getPageById(prepared.tabId);
    if (current?.page === null || current === null || current.id !== prepared.tabId) {
      return result(request.transactionId, "provider-unavailable");
    }
    // A document replacement between public preparation and secret delivery invalidates the plan.
    if (current.page.documentId !== prepared.documentId) {
      return result(request.transactionId, "rejected");
    }

    for (const step of request.form.steps) {
      current = await deps.getPageById(prepared.tabId);
      if (current?.page === null || current === null || current.id !== prepared.tabId) {
        return result(request.transactionId, "provider-unavailable");
      }
      const origin = originFailure(current.page.url, request.expectedDomain);
      if (origin !== null) return result(request.transactionId, origin);
      if ((prepared.liveOrigin && new URL(current.page.url).origin !== prepared.liveOrigin)
        || (prepared.liveExpiresAt !== undefined && Date.now() >= prepared.liveExpiresAt)) return result(request.transactionId, 'rejected');

      const stepValues = valuesForAgentInjectStep(request.values, step);
      let outcome: AgentInjectStepOutcome | null;
      try {
        outcome = await deps.sendStep(
          prepared.tabId,
          request.expectedDomain,
          current.page.documentId,
          step,
          stepValues,
          ...(prepared.requireExistingUsername ? [true] : []),
        );
      } finally {
        wipeValues(stepValues);
      }
      if (outcome === null) return result(request.transactionId, "provider-unavailable");
      if (!outcome.ok) {
        return result(request.transactionId, normalizeFormFailure(outcome.outcome));
      }

      if (step.waitFor !== undefined) {
        const transition = await waitForTransition(
          deps,
          prepared.tabId,
          request.expectedDomain,
          step.waitFor,
        );
        if (transition !== null) return result(request.transactionId, transition);
      }
    }
    return result(request.transactionId, "injected");
  } finally {
    wipeValues(request.values);
  }
}

async function waitForTransition(
  deps: AgentFillDeps,
  tabId: number,
  expectedDomain: string,
  transition: AgentInjectWaitFor,
): Promise<AgentInjectFailure | null> {
  const wait = deps.wait ?? ((milliseconds: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const timeout = transition.timeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS;
  const attempts = Math.max(1, Math.ceil(timeout / TRANSITION_POLL_MS));
  let sawStructuralMiss = false;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await wait(TRANSITION_POLL_MS);
    const current = await deps.getPageById(tabId);
    if (current === null || current.id !== tabId) return "provider-unavailable";
    if (current.page === null) continue;
    const origin = originFailure(current.page.url, expectedDomain);
    if (origin !== null) return origin;
    const outcome = await deps.probeTransition(tabId, expectedDomain, transition.selector);
    if (outcome === null) continue;
    if (outcome.status === "missing") {
      sawStructuralMiss = true;
      continue;
    }
    if (outcome.status === "ready") return null;
    if (outcome.status === "ambiguous") return "stale-form-map";
    return outcome.status;
  }
  return sawStructuralMiss ? "stale-form-map" : "provider-unavailable";
}

function normalizeFormFailure(outcome: AgentInjectFailure): AgentInjectFailure {
  return outcome === "no-password-field"
    || outcome === "no-submit-control"
    || outcome === "ambiguous-form"
    ? "stale-form-map"
    : outcome;
}

function originFailure(url: string, expectedDomain: string): AgentInjectFailure | null {
  if (!isSecurePage(url)) return "insecure-origin";
  return matchesAgentInjectionTarget(url, expectedDomain) ? null : "origin-mismatch";
}

function result(
  transactionId: string | null,
  outcome: AgentInjectionOutcome,
): AgentInjectionResult {
  return {
    protocol: AGENT_INJECT_PROTOCOL,
    type: "inject.result",
    transactionId,
    outcome,
  };
}

function prepareResult(
  nonce: string | null,
  currentUrl: string | null,
  outcome: AgentPrepareResult["outcome"],
): AgentPrepareResult {
  return {
    protocol: AGENT_INJECT_PROTOCOL,
    type: "prepare.result",
    nonce,
    currentUrl,
    outcome,
  };
}

function safeTransactionId(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const transactionId = (value as Record<string, unknown>).transactionId;
  return typeof transactionId === "string" && IDENTIFIER.test(transactionId)
    ? transactionId
    : null;
}

function wipeValues(values: readonly AgentInjectFieldValue[]): void {
  for (const field of values) (field as { value: string }).value = "";
}

export function wipeAgentMessageValues(value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const values = (value as Record<string, unknown>).values;
  if (!Array.isArray(values)) return;
  for (const field of values) {
    if (typeof field !== "object" || field === null || Array.isArray(field)) continue;
    const record = field as Record<string, unknown>;
    if (typeof record.value === "string") record.value = "";
  }
}

async function armPasskey(deps: AgentFillDeps, replay: TransactionReplayGuard, session: AgentProviderSession,
  prepared: PreparedAgentPage | null, raw: unknown): Promise<AgentPasskeyRequestResult> {
  const parsed = agentPasskeyArm.safeParse(raw);
  const base = { protocol: AGENT_INJECT_PROTOCOL, type: 'passkey.request' as const, transactionId: parsed.success ? parsed.data.transactionId : null };
  if (!parsed.success || session.passkey || session.boundDeps || prepared?.liveForm) return { ...base, outcome: 'rejected' };
  if (!prepared || !deps.armPasskey) return { ...base, outcome: 'provider-unavailable' };
  if (!(await replay.consume(parsed.data.transactionId))) return { ...base, outcome: 'rejected' };
  const page = await deps.getPageById(prepared.tabId);
  if (page?.page?.documentId !== prepared.documentId) return { ...base, outcome: 'navigated' };
  const arm = deps.armPasskey(prepared.tabId, prepared.documentId, parsed.data.rpId);
  const state: NonNullable<AgentProviderSession['passkey']> = { tabId: prepared.tabId, transactionId: parsed.data.transactionId, disarm: arm.disarm };
  session.passkey = state;
  const request = await arm.request;
  if (request.outcome !== 'request') {
    if (session.passkey === state) session.passkey = null;
    return { ...base, outcome: request.outcome };
  }
  state.requestId = request.requestId;
  const { outcome: _outcome, ...fields } = request;
  return { ...base, outcome: 'request', request: fields };
}

async function answerPasskey(deps: AgentFillDeps, session: AgentProviderSession, raw: unknown): Promise<AgentPasskeyAnsweredResult> {
  const parsed = agentPasskeyAnswer.safeParse(raw);
  const state = session.passkey;
  session.passkey = null;
  const base = { protocol: AGENT_INJECT_PROTOCOL, type: 'passkey.answered' as const, transactionId: parsed.success ? parsed.data.transactionId : null };
  if (!parsed.success || !state?.requestId || state.transactionId !== parsed.data.transactionId
    || state.requestId !== parsed.data.requestId || !deps.answerPasskey) {
    // The page call is still waiting; refuse it now rather than leave it to its own deadline.
    if (state?.requestId) await deps.answerPasskey?.(state.tabId, state.requestId, null);
    return { ...base, outcome: 'rejected' };
  }
  const delivered = await deps.answerPasskey(state.tabId, state.requestId, parsed.data.assertion);
  return { ...base, outcome: delivered ? 'delivered' : 'rejected' };
}
