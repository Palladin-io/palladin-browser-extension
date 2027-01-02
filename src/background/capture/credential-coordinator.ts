import { captureDocumentKey } from './document-identity';
import type { ManualEntrySaveInput } from '../vault/protocol2/service';
import {
  type CredentialCaptureCommand,
  type CredentialCapturePrompt,
  type CredentialCaptureResult,
  type SubmittedCredential,
  type UsernameChoice,
} from "@shared/messaging/credential-capture";
import { registrableDomain } from "@shared/security/domain";

const PENDING_TTL_MS = 3 * 60_000;
const MAX_PENDING_TABS = 20;

export interface CredentialCaptureSource {
  readonly tabId: number;
  readonly browserDocumentId?: string;
  readonly legacyRouteId?: string;
  readonly legacyTopRouteId?: string;
  readonly documentId: string;
  readonly url: string;
}

export type CredentialWriteTarget =
  | { readonly action: "create"; readonly vaultId: string; readonly label: string; readonly vaultLabel: string }
  | {
      readonly action: "update";
      readonly vaultId: string;
      readonly entryId: string;
      readonly revision: string;
      readonly label: string;
      readonly vaultLabel: string;
      readonly review?: Extract<ManualEntrySaveInput, { entryType: 'credential' }>;
      readonly exactAccount: boolean;
      readonly previousPasswordMatches: boolean;
    };

export interface CredentialCaptureChoices {
  readonly identical: boolean;
  /** The saved login that already holds exactly the submitted account and password. */
  readonly identicalEntry?: { readonly vaultId: string; readonly entryId: string };
  readonly targets: readonly CredentialWriteTarget[];
  readonly defaultIndex: number | null;
}

export interface CaptureSession {
  readonly profileId: string;
  readonly unlocked: boolean;
  readonly generation: number;
}

export interface AutomaticUpdateBinding {
  readonly vaultId: string;
  readonly entryId: string;
  readonly revision: string;
  readonly origin: string;
}

export interface CredentialCapturePreferences {
  isMuted(profileId: string, site: string): Promise<boolean>;
  mute(profileId: string, site: string): Promise<void>;
  isAutomatic(profileId: string, binding: AutomaticUpdateBinding): Promise<boolean>;
  setAutomatic(profileId: string, binding: AutomaticUpdateBinding, enabled: boolean): Promise<void>;
}

export interface CredentialCaptureCoordinatorDeps {
  getSession(): Promise<CaptureSession | null>;
  isSubmissionDocument(source: CredentialCaptureSource): boolean;
  isCurrentDocument(source: CredentialCaptureSource): Promise<boolean>;
  icon?(url: string): Promise<string | undefined>;
  choices(credential: SubmittedCredential, url: string): Promise<CredentialCaptureChoices>;
  save(
    credential: SubmittedCredential,
    url: string,
    target: CredentialWriteTarget,
    stillAuthorized: () => Promise<boolean>,
    review?: Extract<ManualEntrySaveInput, { entryType: 'credential' }>,
  ): Promise<{ readonly action: "created" | "updated"; readonly revision: string; readonly vaultId?: string; readonly entryId?: string }>;
  readonly preferences: CredentialCapturePreferences;
  /** A submitted login that was not rejected belongs to this saved Entry. */
  used?(tabId: number, url: string, vaultId: string, entryId: string): void;
  now?: () => number;
  createId?: () => string;
}

interface PendingCredential {
  readonly id: string;
  readonly submissionId: string;
  profileId: string | null;
  /** The site never offers to save; the submission may only record which saved Entry was used. */
  muted: boolean;
  credential: SubmittedCredential | null;
  readonly usernameOptions: Readonly<Record<UsernameChoice, string>> | null;
  usernameChoice: UsernameChoice | null;
  readonly identifier: string | null;
  readonly origin: string;
  readonly site: string;
  readonly submittedAt: number;
  readonly sourceDocumentId: string;
  source: CredentialCaptureSource;
  outcome: "waiting" | "manual" | "confirmed";
  choices: Map<string, CredentialWriteTarget>;
  defaultTargetId: string | null;
  sessionGeneration: number | null;
  navigationStarted: boolean;
  loading: boolean;
  successorDocumentId: string | null;
}

function origin(url: string): string | null {
  try { const parsed = new URL(url); return parsed.protocol === "https:" ? parsed.origin : null; }
  catch { return null; }
}

function sameDocument(left: CredentialCaptureSource, right: CredentialCaptureSource): boolean {
  return left.tabId === right.tabId && captureDocumentKey(left) === captureDocumentKey(right)
    && left.documentId === right.documentId && origin(left.url) === origin(right.url);
}

export class CredentialCaptureCoordinator {
  /** Plaintext review is available only through the extension-page runtime boundary. */
  async nativeReview(source: CredentialCaptureSource, targetId?: string) {
    const result = await this.dispatch({ channel: "palladin.credential-capture", documentId: source.documentId, type: 'get' }, source);
    if (result.status !== 'prompt' || !result.prompt || result.prompt.state !== 'ready') return null;
    const pending = this.pending.get(source.tabId);
    const icon = pending ? await this.deps.icon?.(pending.source.url).catch(() => undefined) : undefined;
    const session = await this.deps.getSession();
    if (!pending?.credential || !session || !await this.stillAuthorized(pending, session)) return null;
    const target = pending.choices.get(targetId ?? result.prompt.defaultTargetId ?? '');
    return { prompt: result.prompt, ...(pending.usernameOptions ? { usernameOptions: { ...pending.usernameOptions } } : {}),
      entry: target?.action === 'update' && target.review ? { ...target.review,
      ...(!target.review.icon && icon ? { icon } : {}) } : { entryType: 'credential' as const, label: new URL(pending.source.url).hostname,
      username: pending.credential.username, password: pending.credential.password, url: pending.origin,
      notes: '', customFields: [], ...(icon ? { icon } : {}) } };
  }

  nativeSave(source: CredentialCaptureSource, promptId: string, targetId: string,
    autoUpdate: boolean, entry: Extract<ManualEntrySaveInput, { entryType: 'credential' }>, operationAuthorized: () => Promise<boolean> = async () => true): Promise<CredentialCaptureResult> {
    const previous = this.operations.get(source.tabId);
    const operation = (previous ?? Promise.resolve()).then(() => this.saveNative(source, promptId, targetId, autoUpdate, entry, operationAuthorized))
      .catch((): CredentialCaptureResult => ({ status: 'unavailable' }));
    this.operations.set(source.tabId, operation);
    void operation.finally(() => { if (this.operations.get(source.tabId) === operation) this.operations.delete(source.tabId); });
    return operation;
  }

  private async saveNative(source: CredentialCaptureSource, promptId: string, targetId: string,
    autoUpdate: boolean, entry: Extract<ManualEntrySaveInput, { entryType: 'credential' }>, operationAuthorized: () => Promise<boolean> = async () => true): Promise<CredentialCaptureResult> {
    if (!await operationAuthorized()) return { status: 'stale' };
    const pending = this.pending.get(source.tabId);
    const session = await this.deps.getSession();
    if (!pending || pending.id !== promptId || !sameDocument(pending.source, source) || !session?.unlocked
      || pending.sessionGeneration !== session.generation || !await this.stillAuthorized(pending, session)) return { status: 'stale' };
    const target = pending.choices.get(targetId);
    if (!target || !entry.url || origin(entry.url) !== pending.origin) return { status: 'stale' };
    if (!pending.credential) return { status: 'stale' };
    pending.credential = { ...pending.credential, username: entry.username, password: entry.password };
    return this.save(pending, session, target, autoUpdate, entry, operationAuthorized);
  }

  private readonly pending = new Map<number, PendingCredential>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly operations = new Map<number, Promise<CredentialCaptureResult>>();
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(private readonly deps: CredentialCaptureCoordinatorDeps) {
    this.now = deps.now ?? Date.now;
    this.createId = deps.createId ?? (() => crypto.randomUUID());
  }

  dispatch(command: CredentialCaptureCommand, source: CredentialCaptureSource, operationAuthorized: () => Promise<boolean> = async () => true): Promise<CredentialCaptureResult> {
    if (command.documentId !== source.documentId || origin(source.url) === null) return Promise.resolve({ status: "stale" });
    // Admit browser-authenticated submits before storage awaits can race a classic navigation.
    const isSubmission = command.type === "submitted" || command.type === "identifier";
    const submission = isSubmission && this.deps.isSubmissionDocument(source)
      ? this.stage(command, source) : null;
    if (isSubmission && submission === null) return Promise.resolve({ status: "stale" });
    const previous = this.operations.get(source.tabId);
    const operation = (previous ?? Promise.resolve()).then(() => this.handle(command, source, submission, operationAuthorized))
      .catch((): CredentialCaptureResult => {
        if (submission && this.pending.get(source.tabId) === submission) this.clearTab(source.tabId);
        return { status: "unavailable" };
      });
    this.operations.set(source.tabId, operation);
    void operation.finally(() => {
      if (this.operations.get(source.tabId) === operation) this.operations.delete(source.tabId);
    });
    return operation;
  }

  clearTab(tabId: number): void {
    this.pending.delete(tabId);
    const timer = this.timers.get(tabId);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(tabId);
  }

  clear(): void {
    for (const tabId of this.pending.keys()) this.clearTab(tabId);
  }

  navigation(tabId: number, url: string): void {
    const pending = this.pending.get(tabId);
    if (pending && origin(url) !== pending.origin) this.clearTab(tabId);
  }

  navigationStarted(tabId: number): void {
    const pending = this.pending.get(tabId);
    if (!pending) return;
    if (pending.credential === null) return;
    if (pending.outcome !== "waiting" || pending.navigationStarted) this.clearTab(tabId);
    else pending.navigationStarted = true;
  }

  navigationUpdated(tabId: number, status: string): void {
    const pending = this.pending.get(tabId);
    if (!pending) return;
    pending.loading = status === "loading";
    // Chrome also emits loading/complete for history.pushState, without a new document.
    const browserDocumentId = pending.successorDocumentId ?? captureDocumentKey(pending.source);
    if (this.deps.isSubmissionDocument(pending.source.legacyRouteId ? pending.source : { ...pending.source, browserDocumentId })) return;
    if (status === "loading") this.navigationStarted(tabId);
  }

  documentDisconnected(tabId: number, browserDocumentId: string): void {
    const pending = this.pending.get(tabId);
    if (pending?.loading && this.deps.isSubmissionDocument(pending.source.legacyRouteId ? pending.source : { ...pending.source, browserDocumentId })) {
      this.navigationStarted(tabId);
    }
  }

  documentConnected(tabId: number, documentId: string, url: string): void {
    const pending = this.pending.get(tabId);
    if (!pending) return;
    if (origin(url) !== pending.origin) { this.clearTab(tabId); return; }
    if (documentId === captureDocumentKey(pending.source)) return;
    if (pending.credential === null) { pending.successorDocumentId = documentId; return; }
    if (pending.outcome !== "waiting"
      || (pending.successorDocumentId !== null && pending.successorDocumentId !== documentId)) this.clearTab(tabId);
    else pending.successorDocumentId = documentId;
  }

  private async handle(command: CredentialCaptureCommand, source: CredentialCaptureSource,
    submission: PendingCredential | null, operationAuthorized: () => Promise<boolean>): Promise<CredentialCaptureResult> {
    if (submission ? this.pending.get(source.tabId) !== submission
      : !(await this.deps.isCurrentDocument(source))) return { status: "stale" };
    const session = await this.deps.getSession();
    if (session === null) { this.clearTab(source.tabId); return { status: "unavailable" }; }
    if (submission) {
      if ((submission.profileId !== null && submission.profileId !== session.profileId)
        || (submission.sessionGeneration !== null && submission.sessionGeneration !== session.generation)) {
        this.clearTab(source.tabId);
        return { status: "stale" };
      }
      submission.profileId = session.profileId;
      const muted = await this.deps.preferences.isMuted(session.profileId, submission.site);
      const current = await this.deps.getSession();
      if (this.live(source.tabId, session.profileId) !== submission) return { status: "stale" };
      if (current?.profileId !== session.profileId || current.generation !== session.generation) {
        this.clearTab(source.tabId);
        return { status: "stale" };
      }
      submission.muted = muted;
      if (submission.credential === null) submission.sessionGeneration = session.generation;
      return { status: "accepted" };
    }
    if (command.type === "submitted" || command.type === "identifier") return { status: "stale" };
    const pending = this.live(source.tabId, session.profileId);
    if (!pending) return command.type === "resume" ? { status: "accepted" } : { status: "prompt", prompt: null };
    if (pending.origin !== origin(source.url)) { this.clearTab(source.tabId); return { status: "stale" }; }

    if (pending.credential === null) {
      if ((command.type === "resume" && command.hasError)
        || (command.type === "outcome" && command.outcome === "rejected"
          && command.submissionId === pending.submissionId && sameDocument(pending.source, source))) {
        this.clearTab(source.tabId);
        return { status: "dismissed" };
      }
      return command.type === "get" ? { status: "prompt", prompt: null } : { status: "accepted" };
    }

    if (command.type === "resume") {
      // Only a pending submission may cross to one new browser-issued document.
      if (pending.outcome !== "waiting" || captureDocumentKey(source) === pending.sourceDocumentId) {
        return { status: "accepted" };
      }
      if (command.hasError || (command.hasPasswordForm && !command.hasSuccess)) {
        this.rejectPassword(pending, source, session);
        return { status: "dismissed" };
      }
      pending.source = source;
      pending.outcome = command.hasSuccess ? "confirmed" : "manual";
      return this.present(pending, session);
    }
    if (!sameDocument(pending.source, source)) return { status: "stale" };
    if (command.type === "outcome") {
      if (command.submissionId !== pending.submissionId || pending.outcome !== "waiting") return { status: "stale" };
      if (command.outcome === "rejected") { this.rejectPassword(pending, source, session); return { status: "dismissed" }; }
      pending.outcome = command.outcome === "success-message" ? "confirmed" : "manual";
      return this.present(pending, session);
    }
    if (command.type === "get") {
      return pending.outcome === "waiting" ? { status: "prompt", prompt: null } : this.present(pending, session);
    }
    if (command.type === "unlock") return { status: "accepted" };
    if (command.promptId !== pending.id || pending.outcome === "waiting") return { status: "stale" };
    if (command.type === "dismiss" || command.type === "mute") {
      if (command.type === "mute") {
        if (!await this.stillAuthorized(pending, session) || !await operationAuthorized()) return { status: "stale" };
        await this.deps.preferences.mute(session.profileId, pending.site);
      }
      this.clearTab(source.tabId);
      return { status: "dismissed" };
    }
    if (!session.unlocked || pending.sessionGeneration !== session.generation) return { status: "stale" };
    if (command.type === 'choose-username') {
      if (!pending.usernameOptions || !pending.credential || !(await this.stillAuthorized(pending, session))) return { status: 'stale' };
      pending.credential = { ...pending.credential, username: pending.usernameOptions[command.choice] };
      pending.usernameChoice = command.choice;
      pending.choices.clear();
      pending.defaultTargetId = null;
      return this.present(pending, session, true);
    }
    if (pending.usernameOptions && pending.usernameChoice === null) return { status: 'stale' };
    const target = pending.choices.get(command.targetId);
    if (!target) return { status: "stale" };
    return this.save(pending, session, target, command.autoUpdate);
  }

  /** Drops the refused password; the account stays for a retry within its original lifetime. */
  private rejectPassword(pending: PendingCredential, source: CredentialCaptureSource, session: CaptureSession): void {
    const username = pending.credential?.username;
    if (!username || pending.credential?.kind === "password-change") { this.clearTab(source.tabId); return; }
    this.track({ ...pending, credential: null, usernameOptions: null, usernameChoice: null, identifier: username, source,
      outcome: "waiting", choices: new Map(), defaultTargetId: null, sessionGeneration: session.generation,
      navigationStarted: false, loading: false, successorDocumentId: null });
  }

  private track(pending: PendingCredential): void {
    const { tabId } = pending.source;
    this.clearTab(tabId);
    this.pending.set(tabId, pending);
    this.timers.set(tabId, setTimeout(() => this.clearTab(tabId), PENDING_TTL_MS - (this.now() - pending.submittedAt)));
  }

  private stage(
    command: Extract<CredentialCaptureCommand, { type: "submitted" | "identifier" }>,
    source: CredentialCaptureSource,
  ): PendingCredential | null {
    const previous = this.pending.get(source.tabId);
    const usernameOptions = command.type === 'submitted' && command.credential.usernameOptions
      ? { ...command.credential.usernameOptions } : null;
    let credential: SubmittedCredential | null = command.type === "submitted" ? {
      kind: command.credential.kind, username: command.credential.username,
      password: command.credential.password, previousPassword: command.credential.previousPassword,
    } : null;
    const needsAccount = credential !== null && !usernameOptions && !credential.username && credential.kind !== "password-change";
    const inherit = needsAccount && previous !== undefined && previous.credential === null && previous.profileId !== null
      && previous.origin === origin(source.url) && this.now() - previous.submittedAt < PENDING_TTL_MS
      && (sameDocument(previous.source, source) || previous.successorDocumentId === captureDocumentKey(source));
    if (inherit) credential = { ...credential!, username: previous.identifier! };
    else if (needsAccount && credential!.kind !== "login") { this.clearTab(source.tabId); return null; }
    this.clearTab(source.tabId);
    const site = registrableDomain(source.url);
    if (!site) return null;
    if (this.pending.size >= MAX_PENDING_TABS) this.clearTab(this.pending.keys().next().value!);
    const pending: PendingCredential = {
      id: this.createId(), submissionId: command.submissionId, profileId: inherit ? previous!.profileId : null, muted: false,
      credential, usernameOptions, usernameChoice: null,
      identifier: command.type === "identifier" ? command.username : null, origin: origin(source.url)!, site,
      submittedAt: inherit ? previous!.submittedAt : this.now(), sourceDocumentId: captureDocumentKey(source), source,
      outcome: "waiting", choices: new Map(), defaultTargetId: null, sessionGeneration: inherit ? previous!.sessionGeneration : null,
      navigationStarted: false, loading: false, successorDocumentId: null,
    };
    this.track(pending);
    return pending;
  }

  private async present(pending: PendingCredential, session: CaptureSession, refresh = false): Promise<CredentialCaptureResult> {
    if (pending.credential === null) return { status: "prompt", prompt: null };
    if (pending.muted) {
      if (session.unlocked && !pending.usernameOptions) {
        const choices = await this.deps.choices(pending.credential, pending.source.url);
        if (!(await this.stillAuthorized(pending, session))) return { status: "stale" };
        this.reportIdentical(pending, choices);
      }
      this.clearTab(pending.source.tabId);
      return { status: "dismissed" };
    }
    if (!session.unlocked) return { status: "prompt", prompt: this.view(pending, "locked") };
    if (pending.usernameOptions && pending.usernameChoice === null) {
      if (!(await this.stillAuthorized(pending, session))) return { status: 'stale' };
      pending.sessionGeneration = session.generation;
      return { status: 'prompt', prompt: this.view(pending, 'ready') };
    }
    if (refresh || pending.sessionGeneration !== session.generation || pending.choices.size === 0) {
      const choices = await this.deps.choices(pending.credential, pending.source.url);
      if (!(await this.stillAuthorized(pending, session))) return { status: "stale" };
      this.reportIdentical(pending, choices);
      // A remembered account may ask only for the password. Without a known login only an existing Entry can be updated.
      const nothingToUpdate = pending.credential.kind === "login" && !pending.credential.username
        && !choices.targets.some((target) => target.action === "update");
      if (choices.identical || nothingToUpdate) { this.clearTab(pending.source.tabId); return { status: "dismissed" }; }
      const entries = choices.targets.map((target) => [this.createId(), target] as const);
      pending.choices = new Map(entries);
      pending.defaultTargetId = choices.defaultIndex === null ? null : entries[choices.defaultIndex]?.[0] ?? null;
      pending.sessionGeneration = session.generation;
    }
    const exact = [...pending.choices.values()].filter((target) => target.action === "update" && target.exactAccount);
    if (pending.outcome === "confirmed" && pending.credential.kind === "password-change" && exact.length === 1) {
      const target = exact[0]!;
      if (target.action === "update" && target.previousPasswordMatches
        && await this.deps.preferences.isAutomatic(session.profileId, { ...target, origin: pending.origin })) {
        return this.save(pending, session, target, true);
      }
    }
    return { status: "prompt", prompt: this.view(pending, "ready") };
  }

  private reportIdentical(pending: PendingCredential, { identicalEntry }: CredentialCaptureChoices): void {
    if (identicalEntry) this.deps.used?.(pending.source.tabId, pending.source.url, identicalEntry.vaultId, identicalEntry.entryId);
  }

  private async save(
    pending: PendingCredential,
    session: CaptureSession,
    target: CredentialWriteTarget,
    autoUpdate: boolean,
    review?: Extract<ManualEntrySaveInput, { entryType: 'credential' }>,
    operationAuthorized: () => Promise<boolean> = async () => true,
  ): Promise<CredentialCaptureResult> {
    if (pending.credential === null || (pending.usernameOptions && pending.usernameChoice === null)) return { status: "stale" };
    const stillAuthorized = async () => await operationAuthorized() && await this.stillAuthorized(pending, session);
    if (!(await stillAuthorized())) return { status: "stale" };
    let result: Awaited<ReturnType<CredentialCaptureCoordinatorDeps["save"]>>;
    try { result = await this.deps.save(pending.credential, pending.source.url, target, stillAuthorized, review); }
    catch {
      if (!(await stillAuthorized())) return { status: "stale" };
      // Never retry automation after an uncertain write; refresh and ask for a new explicit decision.
      pending.outcome = "manual";
      try {
        const refreshed = await this.present(pending, session, true);
        if (refreshed.status !== "prompt" || !refreshed.prompt) return refreshed;
        const retryTargetId = review ? [...pending.choices].find(([, candidate]) => candidate.action === target.action
          && candidate.vaultId === target.vaultId && (candidate.action === 'create' || target.action === 'update' && candidate.entryId === target.entryId))?.[0] : undefined;
        return { status: "prompt", prompt: { ...refreshed.prompt, ...(retryTargetId ? { defaultTargetId: retryTargetId } : {}), error: "save-failed" } };
      } catch {
        if (!(await stillAuthorized())) return { status: "stale" };
        return { status: "prompt", prompt: { ...this.view(pending, "ready"), error: "save-failed" } };
      }
    }
    if (this.pending.get(pending.source.tabId) === pending) this.clearTab(pending.source.tabId);
    if (result.vaultId && result.entryId) this.deps.used?.(pending.source.tabId, pending.source.url, result.vaultId, result.entryId);
    if (target.action === "update") {
      // Preference failure must not offer a second write after an already committed mutation.
      try {
        await this.deps.preferences.setAutomatic(session.profileId,
          { ...target, revision: result.revision, origin: pending.origin }, autoUpdate);
      } catch { /* The password was saved; automation remains disabled for the new revision. */ }
    }
    return { status: "saved", action: result.action, ...(review && result.vaultId && result.entryId ? { vaultId: result.vaultId, entryId: result.entryId } : {}) };
  }

  private async stillAuthorized(pending: PendingCredential, session: CaptureSession): Promise<boolean> {
    const current = await this.deps.getSession();
    const currentDocument = await this.deps.isCurrentDocument(pending.source);
    return this.pending.get(pending.source.tabId) === pending && this.live(pending.source.tabId, session.profileId) === pending
      && current?.profileId === session.profileId && current.unlocked && current.generation === session.generation
      && currentDocument;
  }

  private live(tabId: number, profileId: string): PendingCredential | null {
    const pending = this.pending.get(tabId);
    if (!pending) return null;
    if (pending.profileId === null) return null;
    if (pending.profileId !== profileId || this.now() - pending.submittedAt >= PENDING_TTL_MS) {
      this.clearTab(tabId);
      return null;
    }
    return pending;
  }

  private view(pending: PendingCredential, state: "locked" | "ready"): CredentialCapturePrompt {
    return {
      id: pending.id, site: pending.site, state,
      ...(state === 'ready' ? { notice: { kind: 'credential' as const, site: new URL(pending.source.url).hostname, name: new URL(pending.source.url).hostname, detail: pending.credential?.username ?? '' } } : {}),
      targets: state === "locked" ? [] : [...pending.choices].map(([id, target]) => ({
        id, action: target.action, label: target.label, vaultLabel: target.vaultLabel,
        ...(target.action === 'update' && target.review?.icon ? { icon: target.review.icon } : {}),
        ...(target.action === 'update' && target.review?.color ? { color: target.review.color } : {}),
      })),
      defaultTargetId: state === "locked" ? null : pending.defaultTargetId,
      ...(state === 'ready' && pending.usernameOptions ? { usernameSelection: { selected: pending.usernameChoice } } : {}),
    };
  }
}
