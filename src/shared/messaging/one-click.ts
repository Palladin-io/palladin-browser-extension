import { loginAddressOf } from '@shared/security/login-address';

export const ONE_CLICK_CHANNEL = 'palladin.one-click.v1' as const;
export const ONE_CLICK_STAGES = ['entry', 'identifier', 'password', 'login', 'totp'] as const;
export type OneClickStage = typeof ONE_CLICK_STAGES[number];
export type LoginFormStage = Extract<OneClickStage, 'identifier' | 'password' | 'login'>;
export const MAX_PAGE_LINKS = 200;
/** `not-found`: the server said so. `signed-out`: another page without a form that still offers sign-in. `no-form`: a page without a form. */
export type LoginAddressMiss = 'not-found' | 'signed-out' | 'no-form';

interface Base { readonly channel: typeof ONE_CLICK_CHANNEL; readonly documentId: string }
export type OneClickCommand =
  | Base & { readonly type: 'start'; readonly vaultId: string; readonly entryId: string }
  | Base & { readonly type: 'resume' | 'dismiss' | 'prompt-missing' | 'session-notice' | 'signed-in' }
  /** After a submitted password the page stayed free of any sign-in step; `links` are its visible links. */
  | Base & { readonly type: 'settled'; readonly links: readonly string[] }
  /** Visible links of this page; the answer names the one that is a known login address. */
  | Base & { readonly type: 'links'; readonly links: readonly string[] }
  /** Asks the worker to open the known login address. The worker never tells which one. */
  | Base & { readonly type: 'navigate'; readonly runId: string }
  | Base & { readonly type: 'address-missed'; readonly runId: string; readonly reason: LoginAddressMiss }
  /** A recognized login form of this page is being submitted. */
  | Base & { readonly type: 'form'; readonly stage: LoginFormStage }
  | Base & { readonly type: 'step'; readonly runId: string; readonly stage: OneClickStage }
  | Base & { readonly type: 'stop'; readonly runId: string };

export interface OneClickRun {
  readonly runId: string;
  readonly vaultId: string;
  readonly entryId: string;
  readonly name: string;
  readonly username: string;
  readonly match: 'exact' | 'related';
  /** This page was opened from a remembered address and has not shown a login form yet. */
  readonly opened: boolean;
}
interface PageHints {
  /** Some login address is known for this site, so matching page links is worthwhile. */
  readonly addressKnown?: true;
  /** A submitted sign-in waits for proof that it succeeded. */
  readonly awaitsSignIn?: true;
}
export type OneClickResult = PageHints & (
  | { readonly status: 'run'; readonly run: OneClickRun }
  | { readonly status: 'link'; readonly link: string }
  | { readonly status: 'granted' | 'idle' | 'stopped' | 'hidden' });

export function isOneClickCommand(value: unknown): value is OneClickCommand {
  if (!record(value) || value.channel !== ONE_CLICK_CHANNEL
    || typeof value.documentId !== 'string' || !/^[a-f0-9]{32}$/.test(value.documentId)) return false;
  const keys = (...extra: string[]) => Object.keys(value).every(key => ['channel', 'type', 'documentId', ...extra].includes(key));
  switch (value.type) {
    case 'start': return keys('vaultId', 'entryId') && id(value.vaultId) && id(value.entryId);
    case 'resume': case 'dismiss': case 'prompt-missing': case 'session-notice': case 'signed-in': return keys();
    case 'links': case 'settled': return keys('links') && list(value.links, link => loginAddressOf(link) === link);
    case 'address-missed': return keys('runId', 'reason') && id(value.runId) && ['not-found', 'signed-out', 'no-form'].includes(String(value.reason));
    case 'form': return keys('stage') && ['identifier', 'password', 'login'].includes(String(value.stage));
    case 'step': return keys('runId', 'stage') && id(value.runId) && ONE_CLICK_STAGES.some(stage => stage === value.stage);
    case 'navigate': case 'stop': return keys('runId') && id(value.runId);
    default: return false;
  }
}

export function isOneClickResult(value: unknown): value is OneClickResult {
  if (!record(value)) return false;
  const only = (...keys: string[]) => Object.keys(value).every(key => ['status', 'addressKnown', 'awaitsSignIn', ...keys].includes(key))
    && [value.addressKnown, value.awaitsSignIn].every(hint => hint === undefined || hint === true);
  if (value.status === 'link') return only('link') && typeof value.link === 'string';
  if (value.status !== 'run') return ['granted', 'idle', 'stopped', 'hidden'].includes(String(value.status)) && only();
  const run = value.run;
  return only('run') && record(run) && id(run.runId) && id(run.vaultId) && id(run.entryId) && typeof run.name === 'string'
    && typeof run.username === 'string' && (run.match === 'exact' || run.match === 'related') && typeof run.opened === 'boolean';
}

function list(value: unknown, valid: (item: string) => boolean): boolean {
  return Array.isArray(value) && value.length <= MAX_PAGE_LINKS && value.every(item => typeof item === 'string' && valid(item));
}
function id(value: unknown): value is string { return typeof value === 'string' && value.length >= 1 && value.length <= 256; }
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
