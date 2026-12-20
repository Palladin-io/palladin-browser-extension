import {
  PASSKEY_CHANNEL,
  passkeyPageResult,
  passkeySettled,
  type PasskeyBeginResult,
  type PasskeyChoice,
  type PasskeyContentCommand,
  type PasskeyPageRequest,
  type PasskeyPageResult,
  type PasskeySignResult,
} from '@shared/messaging/passkey';

export interface PasskeySurface {
  showSignIn(rpId: string, passkeys: readonly PasskeyChoice[]): void;
  showLocked(purpose: 'save' | 'sign-in'): void;
  hide(): void;
}
export interface PasskeySurfaceEvents {
  signIn(passkey: PasskeyChoice): Promise<void>;
  unlock(): Promise<boolean>;
  anotherDevice(): void;
}
export interface PasskeyControllerDeps {
  readonly documentId: string;
  send(command: PasskeyContentCommand): Promise<unknown>;
  /** Answers the page's pending `navigator.credentials` call. */
  reply(requestId: string, result: PasskeyPageResult): void;
  surface(events: PasskeySurfaceEvents): PasskeySurface;
  /** The field suggestions re-read the passkeys of a conditional request. */
  refreshSuggestions(): void;
  openSaveReview(requestId: string, onClosed: () => void): Promise<boolean>;
  closeSaveReview(): void;
}

interface Current { readonly requestId: string; readonly request: PasskeyPageRequest; locked: boolean; reviewing: boolean; agent: boolean }
const FALLBACK: PasskeyPageResult = { status: 'fallback' };

/**
 * Isolated-world side of one intercepted WebAuthn request at a time. It shows Palladin's own
 * surfaces and relays the worker's outcome; it never builds client data or touches a key.
 */
export class PasskeyController {
  private current: Current | null = null;
  private readonly surface: PasskeySurface;

  constructor(private readonly deps: PasskeyControllerDeps) {
    this.surface = deps.surface({
      signIn: async passkey => this.signIn(passkey),
      unlock: async () => this.unlock(),
      anotherDevice: () => { const current = this.current; if (current) void this.finish(current, true); },
    });
  }

  request(requestId: string, request: PasskeyPageRequest): void {
    const previous = this.current;
    // A newer call from the same document replaces the pending one instead of being rejected.
    if (previous) void this.finish(previous, true, true);
    const current = { requestId, request, locked: false, reviewing: false, agent: false };
    this.current = current;
    void this.begin(current);
  }

  cancel(requestId: string): void {
    if (this.current?.requestId === requestId) void this.finish(this.current, true);
  }

  /** Worker push for an outcome chosen outside the page: the save frame or a field suggestion. */
  settled(raw: unknown): void {
    const parsed = passkeySettled.safeParse(raw);
    const current = this.current;
    if (!parsed.success || !current || current.requestId !== parsed.data.requestId) return;
    this.release(current, parsed.data.result);
  }

  /** Locking clears the worker's request; it resumes from the beginning after the next unlock. */
  sessionChanged(unlocked: boolean): void {
    const current = this.current;
    if (!current) return;
    if (unlocked) {
      if (current.locked) { current.locked = false; void this.begin(current); }
      return;
    }
    // The save frame closes on lock and ends its request itself. An armed Agent's request does
    // not depend on the member's Vault and must not restart into the member's own flow.
    if (current.reviewing || current.locked || current.agent) return;
    current.locked = true;
    if (current.request.kind === 'get' && current.request.conditional) this.deps.refreshSuggestions();
    else this.surface.showLocked(current.request.kind === 'create' ? 'save' : 'sign-in');
  }

  stop(): void { const current = this.current; if (current) this.release(current, FALLBACK); }

  private async begin(current: Current): Promise<void> {
    const raw = await this.deps.send({ channel: PASSKEY_CHANNEL, type: 'begin', documentId: this.deps.documentId,
      requestId: current.requestId, request: current.request }).catch(() => null);
    if (this.current !== current) return;
    const result = beginResult(raw);
    const conditional = current.request.kind === 'get' && current.request.conditional;
    // The armed Agent answers through the worker; Palladin shows nothing in its tab.
    if (result?.status === 'agent') {
      current.agent = true;
      current.locked = false;
      this.surface.hide();
      return;
    }
    if (result?.status === 'locked') {
      current.locked = true;
      // Field suggestions already offer the unlock; a window appears only for an explicit request.
      if (!conditional) this.surface.showLocked(current.request.kind === 'create' ? 'save' : 'sign-in');
      return;
    }
    if (result?.status === 'choices' && result.choices.length > 0) {
      if (conditional) this.deps.refreshSuggestions();
      else this.surface.showSignIn(result.rpId, result.choices);
      return;
    }
    if (result?.status === 'review' && current.request.kind === 'create') {
      this.surface.hide();
      current.reviewing = true;
      const opened = await this.deps.openSaveReview(current.requestId, () => {
        if (this.current === current && current.reviewing) void this.finish(current, false);
      });
      if (!opened && this.current === current) void this.finish(current, false);
      return;
    }
    this.release(current, FALLBACK);
  }

  private async signIn(passkey: PasskeyChoice): Promise<void> {
    const current = this.current;
    if (!current) throw new Error('No pending request');
    const raw = await this.deps.send({ channel: PASSKEY_CHANNEL, type: 'sign', documentId: this.deps.documentId,
      requestId: current.requestId, vaultId: passkey.vaultId, entryId: passkey.entryId }).catch(() => null);
    const result = signResult(raw);
    if (this.current !== current || result?.status !== 'credential') throw new Error('Sign-in failed');
    this.release(current, { status: 'credential', credential: result.credential });
  }

  private async unlock(): Promise<boolean> {
    const raw = await this.deps.send({ channel: PASSKEY_CHANNEL, type: 'unlock', documentId: this.deps.documentId }).catch(() => null);
    return !!raw && typeof raw === 'object' && (raw as { status?: unknown }).status === 'opened';
  }

  /** Ends the request with the worker; a credential produced meanwhile still reaches the page. */
  private async finish(current: Current, closeReview: boolean, superseded = false): Promise<void> {
    if (this.current !== current) return;
    this.current = null;
    current.reviewing = false;
    this.surface.hide();
    if (closeReview) this.deps.closeSaveReview();
    if (current.request.kind === 'get' && current.request.conditional) this.deps.refreshSuggestions();
    const raw = await this.deps.send({ channel: PASSKEY_CHANNEL, type: 'end', documentId: this.deps.documentId, requestId: current.requestId })
      .catch(() => null);
    const parsed = passkeyPageResult.safeParse(raw);
    // A replaced request never opens the browser's own prompt; only a credential already made still reaches the page.
    const result = parsed.success && parsed.data.status === 'credential' ? parsed.data : superseded ? { status: 'aborted' as const } : parsed.success ? parsed.data : FALLBACK;
    this.deps.reply(current.requestId, result);
  }

  private release(current: Current, result: PasskeyPageResult): void {
    if (this.current !== current) return;
    this.current = null;
    current.reviewing = false;
    this.surface.hide();
    if (current.request.kind === 'get' && current.request.conditional) this.deps.refreshSuggestions();
    this.deps.reply(current.requestId, result);
  }
}

function beginResult(raw: unknown): PasskeyBeginResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.status === 'fallback' || value.status === 'locked' || value.status === 'review' || value.status === 'agent') return { status: value.status };
  if (value.status !== 'choices' || typeof value.rpId !== 'string' || !Array.isArray(value.choices)) return null;
  const choices = value.choices.filter(isChoice);
  return choices.length === value.choices.length ? { status: 'choices', rpId: value.rpId, choices } : null;
}

function isChoice(value: unknown): value is PasskeyChoice {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return ['vaultId', 'entryId', 'name', 'account', 'vaultName'].every(key => typeof item[key] === 'string')
    && (item.iconDataUrl === undefined || typeof item.iconDataUrl === 'string' && item.iconDataUrl.startsWith('data:image/png;base64,'));
}

function signResult(raw: unknown): PasskeySignResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (value.status === 'failed') return { status: 'failed' };
  const parsed = passkeyPageResult.safeParse(raw);
  return parsed.success && parsed.data.status === 'credential' ? parsed.data : null;
}
