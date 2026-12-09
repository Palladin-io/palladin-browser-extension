import type { CredentialCapturePreferences } from '../capture/credential-coordinator';
import { captureDocumentKey } from '../capture/document-identity';
import type {
  FederatedSignInCommand,
  FederatedSignInResult,
  SignInAccountOption,
  SignInAccountSource,
  SignInLocale,
  SignInPrompt,
  SignInTargetOption,
  ProviderScreenShape,
} from '@shared/messaging/federated-signin';
import { MAX_SIGN_IN_PROMPT_ACCOUNTS, MAX_SIGN_IN_PROMPT_TARGETS } from '@shared/messaging/federated-signin';
import { registrableDomain } from '@shared/security/domain';
import {
  normalizeSignInAccount, sameSignInAccount, sameSignInEntry, type SignInBinding, type SignInEntryReference,
} from '@shared/signin/binding';
import {
  classifyProviderUrl,
  isGoogleAccountPage,
  isAuthorizationErrorReturn,
  isProviderSignInHost,
  isUnsupportedAuthorizationRequest,
  SIGN_IN_PROVIDER_ACCOUNT_DOMAINS,
  type ProviderPage,
  type SignInProvider,
} from '@shared/signin/providers';
import type { EntryMetadata } from '../vault/entry-metadata';
import type { SignInDiagnostic } from '../telemetry/form-compatibility';
import type { SignInTargets, SignInWriteTarget } from '../vault/protocol2/credential-writer';

const FLOW_TTL_MS = 10 * 60_000;
const MAX_FLOWS = 20;
const MAX_CREATE_TARGETS = 8;

export interface SignInSource {
  readonly tabId: number;
  readonly browserDocumentId?: string;
  readonly legacyRouteId?: string;
  readonly legacyTopRouteId?: string;
  readonly documentId: string;
  readonly url: string;
}

export interface ProviderAccount {
  readonly account: string;
  readonly entry: SignInEntryReference | null;
  /** Entry name and Vault label shown so the user can tell same-account Credentials apart. */
  readonly context: string;
  readonly icon?: string;
}

export interface SignInSession {
  readonly profileId?: string;
  readonly unlocked: boolean;
  readonly generation: number;
}

export interface FederatedSignInDeps {
  preferences?: Pick<CredentialCapturePreferences, 'isMuted' | 'mute'>;
  getSession(): Promise<SignInSession | null>;
  /** Provider Credentials from the local cache; `entry` is set only for discoverable ones. */
  providerAccounts(provider: SignInProvider): Promise<ProviderAccount[]>;
  targets(url: string): Promise<SignInTargets>;
  /** Exact-host Credentials read from the local encrypted cache only. */
  localBindings(url: string): Promise<SignInTargets['credentials']>;
  save(url: string, target: SignInWriteTarget, binding: SignInBinding, label: string,
    stillAuthorized: () => Promise<boolean>, entryName?: string): Promise<{ action: 'created' | 'updated'; vaultId?: string; entryId?: string }>;
  isCurrentDocument(source: SignInSource): Promise<boolean>;
  /** True once the browser has registered a newer top-frame document in the source tab. */
  isSupersededDocument(source: SignInSource): boolean;
  notify(tabId: number): void;
  /** Value-free compatibility diagnostics; URLs passed here are browser-authored. */
  diagnostic?(diagnostic: SignInDiagnostic): void;
  now?: () => number;
  createId?: () => string;
}

interface StoredPrompt {
  readonly view: SignInPrompt;
  readonly accounts: Map<string, { account: string | null; entry: SignInEntryReference | null }>;
  readonly targets: Map<string, SignInWriteTarget>;
  readonly documentId: string;
  readonly browserDocumentId: string;
}

interface Flow {
  readonly serviceTabId: number;
  readonly serviceOrigin: string;
  readonly startedAt: number;
  readonly providerTabIds: Set<number>;
  provider: SignInProvider | null;
  phase: 'started' | 'provider' | 'returned';
  /** Submitted by the user on Google's own page in this flow; memory only. */
  observedAccount: string | null;
  /** Last value-free provider screen shape and its provider page URL, for diagnostics only. */
  providerScreen: { readonly shape: ProviderScreenShape; readonly url: string } | null;
  diagnosed: boolean;
  usedAccount: string | null;
  usedEntry: SignInEntryReference | null;
  usedManually: boolean;
  chosen: SignInBinding | null;
  /** The chosen account was already handed to a provider chooser; a return to the chooser stays manual. */
  chooserUsed: boolean;
  prompt: StoredPrompt | null;
  /** Single in-flight build per document, so concurrent refreshes return the same prompt IDs. */
  building: { readonly documentKey: string; readonly view: Promise<SignInPrompt | null> } | null;
  error: boolean;
}

interface StoredSuggestion {
  readonly tabId: number;
  readonly browserDocumentId: string;
  readonly binding: SignInBinding;
}

export const SIGN_IN_FIELD_LABELS: Readonly<Record<SignInLocale, string>> = {
  en: 'Sign-in method',
  pl: 'Metoda logowania',
};

function httpsOrigin(url: string): string | null {
  try { const parsed = new URL(url); return parsed.protocol === 'https:' ? parsed.origin : null; } catch { return null; }
}

function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

/**
 * Memory-only coordinator. A flow starts on an HTTPS service page and is
 * linked to a provider only by a browser-authored authorization URL in the same
 * tab or in a popup opened by that tab. Returning is not proof of success, so
 * remembering always waits for an explicit choice in the closed surface.
 * Nothing about OAuth codes, tokens, state or cookies is read or stored.
 */
export class FederatedSignInCoordinator {
  private readonly flows = new Map<number, Flow>();
  private readonly lastServiceOrigin = new Map<number, string>();
  /** Tab IDs that already had a registered top-frame document; values only, kept across lock. */
  private readonly knownTabs = new Set<number>();
  private readonly suggestions = new Map<string, StoredSuggestion>();
  private readonly mutedHosts = new Set<string>();
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(private readonly deps: FederatedSignInDeps) {
    this.now = deps.now ?? Date.now;
    this.createId = deps.createId ?? (() => crypto.randomUUID().replaceAll('-', ''));
  }

  /** Called for every browser-registered top-frame document. */
  documentConnected(tabId: number, url: string, openerTabId: number | undefined): void {
    this.expire();
    const fresh = !this.knownTabs.has(tabId);
    this.knownTabs.add(tabId);
    const page = classifyProviderUrl(url);
    if (page !== null) {
      this.providerDocument(tabId, page, fresh ? openerTabId : undefined);
      return;
    }
    if (isProviderSignInHost(url)) return;
    if (isUnsupportedAuthorizationRequest(url)) this.deps.diagnostic?.({ event: 'provider-unsupported', authorizationUrl: url });
    const origin = httpsOrigin(url);
    const popupFlow = this.flowForProviderTab(tabId);
    if (popupFlow !== null && popupFlow.serviceTabId !== tabId) {
      if (isAuthorizationErrorReturn(url)) {
        this.cancel(popupFlow);
        return;
      }
      if (popupFlow.phase === 'provider' && origin !== null
        && registrableDomain(origin) === registrableDomain(popupFlow.serviceOrigin)) {
        this.returned(popupFlow);
        return;
      }
      // A popup that browses to an unrelated site no longer represents this sign-in.
      popupFlow.providerTabIds.delete(tabId);
    }
    const flow = this.flows.get(tabId);
    if (flow !== undefined && flow.phase === 'provider') {
      if (origin !== null && registrableDomain(origin) === registrableDomain(flow.serviceOrigin)) {
        if (isAuthorizationErrorReturn(url)) this.cancel(flow);
        else this.returned(flow);
      }
    } else if (flow !== undefined && flow.phase === 'returned' && (origin === null
      || registrableDomain(origin) !== registrableDomain(flow.serviceOrigin))) {
      this.flows.delete(tabId);
    }
    if (origin !== null) this.lastServiceOrigin.set(tabId, origin);
    else this.lastServiceOrigin.delete(tabId);
  }

  tabRemoved(tabId: number): void {
    this.lastServiceOrigin.delete(tabId);
    this.knownTabs.delete(tabId);
    for (const [key, suggestion] of this.suggestions) if (suggestion.tabId === tabId) this.suggestions.delete(key);
    this.flows.delete(tabId);
    for (const flow of this.flows.values()) {
      if (!flow.providerTabIds.delete(tabId) || flow.phase !== 'provider' || flow.providerTabIds.size > 0) continue;
      // A closed popup cannot prove success or cancellation; only ask.
      this.returned(flow);
    }
  }

  /** Session lock or account change discards every pending observation. */
  clear(): void {
    this.flows.clear();
    this.suggestions.clear();
    this.mutedHosts.clear();
  }

  /**
   * Account that Palladin itself filled on the provider page during this flow.
   * The username comes from the unlocked MemberIndex, never from page text. An
   * automatic fill is only offered as an option: the user may still switch
   * accounts in the provider's own chooser, which Palladin cannot observe.
   */
  providerFilled(tabId: number, url: string,
    entry: Pick<EntryMetadata, 'username' | 'urlDomain' | 'vaultId' | 'id'> | undefined,
    intent: 'automatic' | 'manual'): void {
    if (!isProviderSignInHost(url)) return;
    const flow = this.flowForProviderTab(tabId) ?? this.flows.get(tabId);
    const account = normalizeSignInAccount(entry?.username ?? null);
    if (flow?.phase !== 'provider' || flow.provider === null || account === null || account.length > 256) return;
    if (!SIGN_IN_PROVIDER_ACCOUNT_DOMAINS[flow.provider].includes(registrableDomain(entry?.urlDomain) ?? '')) return;
    flow.usedAccount = account;
    flow.usedEntry = entry === undefined ? null : { vaultId: entry.vaultId, entryId: entry.id };
    flow.usedManually = intent === 'manual';
  }

  /** Explicitly chosen provider account to rank first on that provider's page. */
  preferredProviderEntry(tabId: number, url: string, candidates: readonly EntryMetadata[]): EntryMetadata | null {
    if (!isProviderSignInHost(url)) return null;
    const flow = this.flowForProviderTab(tabId) ?? this.flows.get(tabId);
    const chosen = flow?.chosen ?? null;
    if (flow?.phase !== 'provider' || chosen === null || chosen.provider !== flow.provider) return null;
    // A referenced Credential whose username changed must not redirect the explicitly chosen account.
    const matches = chosen.entry !== null
      ? candidates.filter((entry) => sameSignInEntry({ vaultId: entry.vaultId, entryId: entry.id }, chosen.entry)
        && (chosen.account === null || sameSignInAccount(entry.username ?? null, chosen.account)))
      : chosen.account === null ? []
        : candidates.filter((entry) => sameSignInAccount(entry.username ?? null, chosen.account));
    return matches.length === 1 ? matches[0]! : null;
  }

  async dispatch(command: FederatedSignInCommand, source: SignInSource, entryName?: string, operationAuthorized?: () => Promise<boolean>,
    manualAccount?: string): Promise<FederatedSignInResult> {
    if (operationAuthorized && !await operationAuthorized()) return { status: 'stale' };
    this.expire();
    const origin = httpsOrigin(source.url);
    if (origin === null) return { status: 'stale' };
    switch (command.type) {
      case 'intent':
        // A click that navigates away may be delivered after the provider round trip;
        // it must not replace the flow that the newer documents advanced.
        if (this.deps.isSupersededDocument(source)) return { status: 'stale' };
        this.start(source.tabId, origin);
        return { status: 'accepted' };
      case 'account':
        return this.observeAccount(command.account, source);
      case 'screen':
        return this.observeScreen(command.screen, source);
      case 'suggest':
        return this.suggest(source);
      case 'chooser':
        return this.chooserAccount(source);
      case 'choose':
        return this.choose(command.suggestionId, source, origin);
      case 'get':
        return { status: 'prompt', prompt: await this.prompt(source) };
      case 'confirm':
        return this.confirm(command, source, entryName, operationAuthorized, manualAccount);
      case 'mute': {
        const flow = this.flows.get(source.tabId), stored = flow?.prompt;
        const session = await this.deps.getSession();
        if (!flow || !stored || stored.view.id !== command.promptId || !session?.unlocked || !session.profileId || !this.deps.preferences
          || stored.browserDocumentId !== captureDocumentKey(source) || stored.documentId !== source.documentId
          || !this.sameService(source.url, flow) || !await this.deps.isCurrentDocument(source)
          || operationAuthorized && !await operationAuthorized()) return { status: 'stale' };
        const current = await this.deps.getSession();
        if (!current?.unlocked || current.generation !== session.generation || current.profileId !== session.profileId
          || this.flows.get(source.tabId) !== flow) return { status: 'stale' };
        await this.deps.preferences.mute(session.profileId, registrableDomain(flow.serviceOrigin) ?? hostOf(flow.serviceOrigin));
        this.flows.delete(source.tabId);
        return { status: 'dismissed' };
      }
      case 'dismiss': {
        const flow = this.flows.get(source.tabId);
        if (flow?.prompt?.view.id === command.promptId) {
          this.mutedHosts.add(hostOf(flow.serviceOrigin));
          this.flows.delete(source.tabId);
        }
        return { status: 'dismissed' };
      }
      case 'unlock':
        return { status: 'accepted' };
    }
  }

  private async observeAccount(raw: string, source: SignInSource): Promise<FederatedSignInResult> {
    if (!isGoogleAccountPage(source.url)) return { status: 'stale' };
    const flow = this.flowForProviderTab(source.tabId) ?? this.flows.get(source.tabId);
    const session = await this.deps.getSession();
    const account = normalizeSignInAccount(raw);
    if (!session?.unlocked || account === null || flow?.phase !== 'provider' || flow.provider !== 'google'
      || this.flows.get(flow.serviceTabId) !== flow) return { status: 'stale' };
    flow.observedAccount = account;
    return { status: 'accepted' };
  }

  /**
   * The account the user explicitly chose in Palladin for this flow, released once
   * to Google's own account chooser in the flow's tab or popup so it can select
   * that row. The page cannot name the account; it only receives the worker's choice.
   */
  private async chooserAccount(source: SignInSource): Promise<FederatedSignInResult> {
    if (!isGoogleAccountPage(source.url)) return { status: 'stale' };
    const flow = this.flowForProviderTab(source.tabId) ?? this.flows.get(source.tabId);
    const account = flow?.chosen?.account ?? null;
    if (flow?.phase !== 'provider' || flow.provider !== 'google' || flow.chosen?.provider !== 'google'
      || account === null || flow.chooserUsed || this.flows.get(flow.serviceTabId) !== flow) return { status: 'stale' };
    if (!(await this.deps.getSession())?.unlocked || this.flows.get(flow.serviceTabId) !== flow || flow.chooserUsed) return { status: 'stale' };
    flow.chooserUsed = true;
    return { status: 'account', account };
  }

  private observeScreen(shape: ProviderScreenShape, source: SignInSource): FederatedSignInResult {
    if (!isProviderSignInHost(source.url)) return { status: 'stale' };
    const flow = this.flowForProviderTab(source.tabId) ?? this.flows.get(source.tabId);
    if (flow?.phase !== 'provider' || this.flows.get(flow.serviceTabId) !== flow) return { status: 'stale' };
    flow.providerScreen = { shape, url: source.url };
    return { status: 'accepted' };
  }

  private start(tabId: number, serviceOrigin: string): Flow {
    const existing = this.flows.get(tabId);
    if (existing !== undefined && existing.serviceOrigin === serviceOrigin && existing.phase !== 'returned') return existing;
    if (this.flows.size >= MAX_FLOWS) {
      const oldest = [...this.flows.entries()].sort((left, right) => left[1].startedAt - right[1].startedAt)[0];
      if (oldest) this.flows.delete(oldest[0]);
    }
    const flow: Flow = { serviceTabId: tabId, serviceOrigin, startedAt: this.now(), providerTabIds: new Set(),
      provider: null, phase: 'started', observedAccount: null, providerScreen: null, diagnosed: false, usedAccount: null, usedEntry: null, usedManually: false, chosen: null, chooserUsed: false, prompt: null, building: null, error: false };
    this.flows.set(tabId, flow);
    return flow;
  }

  /**
   * Links a provider document to the service tab (same tab) or to the opener of
   * a popup. Without an explicit intent, only a third-party authorization
   * request may start a flow; the provider's own sign-in pages never do.
   */
  private providerDocument(tabId: number, page: ProviderPage, openerTabId: number | undefined): void {
    let flow = this.flowForProviderTab(tabId) ?? this.activeFlow(tabId);
    if (flow === null && openerTabId !== undefined && openerTabId !== tabId) {
      flow = this.activeFlow(openerTabId);
      const openerOrigin = this.lastServiceOrigin.get(openerTabId);
      if (flow === null && page.authorizationRequest && openerOrigin !== undefined) flow = this.start(openerTabId, openerOrigin);
    }
    if (flow === null) {
      const previous = this.lastServiceOrigin.get(tabId);
      if (previous === undefined || !page.authorizationRequest) return;
      flow = this.start(tabId, previous);
    }
    // Only an authorization request may establish or switch the provider; a
    // generic provider sign-in page can merely continue an established flow.
    if (flow.provider !== page.provider && !page.authorizationRequest) return;
    if (flow.provider !== null && flow.provider !== page.provider) {
      flow.observedAccount = null; flow.providerScreen = null; flow.usedAccount = null; flow.usedEntry = null; flow.usedManually = false;
    }
    flow.provider = page.provider;
    flow.phase = 'provider';
    if (tabId !== flow.serviceTabId) flow.providerTabIds.add(tabId);
  }

  private activeFlow(tabId: number): Flow | null {
    const flow = this.flows.get(tabId);
    return flow === undefined || flow.phase === 'returned' ? null : flow;
  }

  /** The return may land on another host of the same registrable domain; writes stay bound to the start host. */
  private sameService(url: string, flow: Flow): boolean {
    const origin = httpsOrigin(url);
    return origin !== null && registrableDomain(origin) === registrableDomain(flow.serviceOrigin);
  }

  private flowForProviderTab(tabId: number): Flow | null {
    for (const flow of this.flows.values()) if (flow.providerTabIds.has(tabId)) return flow;
    return null;
  }

  private returned(flow: Flow): void {
    if (flow.provider === null || this.mutedHosts.has(hostOf(flow.serviceOrigin))) {
      this.flows.delete(flow.serviceTabId);
      return;
    }
    flow.phase = 'returned';
    flow.providerTabIds.clear();
    this.deps.notify(flow.serviceTabId);
  }

  private cancel(flow: Flow): void {
    this.flows.delete(flow.serviceTabId);
  }

  private expire(): void {
    const now = this.now();
    for (const [tabId, flow] of this.flows) if (now - flow.startedAt > FLOW_TTL_MS) this.flows.delete(tabId);
  }

  private async suggest(source: SignInSource): Promise<FederatedSignInResult> {
    const session = await this.deps.getSession();
    if (!session?.unlocked) return { status: 'suggestions', suggestions: [] };
    // Local encrypted cache only: an ordinary page load never asks the server about this site.
    const local = await this.deps.localBindings(source.url);
    for (const [key, suggestion] of this.suggestions) if (suggestion.tabId === source.tabId) this.suggestions.delete(key);
    const suggestions = local.flatMap((credential) => {
      if (credential.signIn.status !== 'recognized') return [];
      const id = this.createId();
      this.suggestions.set(id, { tabId: source.tabId, browserDocumentId: captureDocumentKey(source),
        binding: credential.signIn.binding });
      return [{ id, provider: credential.signIn.binding.provider, account: credential.signIn.binding.account,
        label: credential.label, vaultLabel: credential.vaultLabel }];
    }).slice(0, 20);
    if ((await this.deps.getSession())?.generation !== session.generation) return { status: 'suggestions', suggestions: [] };
    return { status: 'suggestions', suggestions };
  }

  private choose(suggestionId: string, source: SignInSource, origin: string): FederatedSignInResult {
    const suggestion = this.suggestions.get(suggestionId);
    if (suggestion === undefined || suggestion.tabId !== source.tabId
      || suggestion.browserDocumentId !== captureDocumentKey(source)) return { status: 'stale' };
    const flow = this.start(source.tabId, origin);
    flow.chosen = suggestion.binding;
    return { status: 'chosen', provider: suggestion.binding.provider };
  }

  private async prompt(source: SignInSource): Promise<SignInPrompt | null> {
    const flow = this.flows.get(source.tabId);
    if (flow === undefined || flow.phase !== 'returned' || flow.provider === null
      || !this.sameService(source.url, flow)) return null;
    const site = hostOf(flow.serviceOrigin);
    const session = await this.deps.getSession();
    if (!session?.unlocked) {
      return { id: flow.prompt?.view.id ?? this.createId(), site, provider: flow.provider, state: 'locked',
        accounts: [], targets: [], defaultAccountId: null, defaultTargetId: null };
    }
    if (session.profileId && await this.deps.preferences?.isMuted(session.profileId, registrableDomain(flow.serviceOrigin) ?? site)) return null;
    if (flow.prompt !== null && flow.prompt.browserDocumentId === captureDocumentKey(source)
      && flow.prompt.documentId === source.documentId) {
      return flow.error ? { ...flow.prompt.view, error: 'save-failed' } : flow.prompt.view;
    }
    const documentKey = `${captureDocumentKey(source)}:${source.documentId}`;
    if (flow.building?.documentKey === documentKey) return flow.building.view;
    const view = this.buildPrompt(flow, source, session, site);
    flow.building = { documentKey, view };
    try { return await view; } finally { if (flow.building?.view === view) flow.building = null; }
  }

  private async buildPrompt(flow: Flow, source: SignInSource, session: SignInSession, site: string): Promise<SignInPrompt | null> {
    const provider = flow.provider!;
    const [targets, providerAccounts] = await Promise.all([
      this.deps.targets(flow.serviceOrigin), this.deps.providerAccounts(provider)]);
    if ((await this.deps.getSession())?.generation !== session.generation || this.flows.get(source.tabId) !== flow) return null;
    const chosenSame = flow.chosen?.provider === provider;
    // A Palladin fill of a different account than the one chosen is an account switch: never suppress or guess.
    const evidence = flow.observedAccount ?? flow.usedAccount;
    const switched = chosenSame && evidence !== null && !sameSignInAccount(evidence, flow.chosen!.account);
    // The identifier submitted on Google's page only preselects: the user may still finish with another account.
    const confirmed = switched ? (flow.usedManually ? flow.usedAccount : null)
      : chosenSame ? flow.chosen!.account : flow.usedManually ? flow.usedAccount : null;
    // A prefilled guess is only a visible suggestion; it never proves that nothing needs saving.
    const soleAccount = providerAccounts.length > 0 && providerAccounts.every((candidate) =>
      sameSignInAccount(candidate.account, providerAccounts[0]!.account)) ? providerAccounts[0]!.account : null;
    const preferred = flow.observedAccount ?? confirmed ?? flow.usedAccount ?? (chosenSame ? null : soleAccount);
    const alreadyRemembered = !switched && (chosenSame || confirmed !== null)
      && targets.credentials.some((credential) => credential.signIn.status === 'recognized'
        && credential.signIn.binding.provider === provider && sameSignInAccount(credential.signIn.binding.account, confirmed));
    // Diagnosed on every completed round trip, whether or not a save prompt follows.
    if (flow.observedAccount === null && !flow.diagnosed) {
      flow.diagnosed = true;
      this.deps.diagnostic?.({ event: 'account-not-observed', serviceUrl: flow.serviceOrigin, provider,
        providerUrl: flow.providerScreen?.url ?? null, screen: flow.providerScreen?.shape ?? null });
    }
    if (alreadyRemembered) {
      this.flows.delete(source.tabId);
      return null;
    }
    const accounts = new Map<string, { account: string | null; entry: SignInEntryReference | null }>();
    const accountViews: SignInAccountOption[] = [];
    // An Agent-visible reference is attached only to a discoverable provider Credential the user can pick.
    const discoverable = (entry: SignInEntryReference | null) => entry === null ? null
      : providerAccounts.find((candidate) => sameSignInEntry(candidate.entry, entry))?.entry ?? null;
    // Each choice is one (account, Entry) pair: an account-only choice is never silently
    // upgraded to an Entry reference, and same-account Credentials stay separate.
    const contextOf = (entry: SignInEntryReference | null) => entry === null ? undefined
      : providerAccounts.find((candidate) => sameSignInEntry(candidate.entry, entry))?.context;
    const addAccount = (value: string | null, entry: SignInEntryReference | null, sourceKind: SignInAccountSource) => {
      // Keep one slot for "Account not specified" within the content guard limit.
      if (value !== null && accountViews.length >= MAX_SIGN_IN_PROMPT_ACCOUNTS - 1) return;
      if (value !== null && [...accounts.values()].some((candidate) => sameSignInAccount(candidate.account, value)
        && sameSignInEntry(candidate.entry, entry))) return;
      const id = this.createId();
      accounts.set(id, { account: value, entry });
      const context = contextOf(entry);
      const icon = providerAccounts.find(candidate => sameSignInEntry(candidate.entry, entry) && entry !== null)?.icon;
      accountViews.push({ ...(icon ? { icon } : {}), id, label: value ?? '', source: sourceKind, ...(context ? { context } : {}) });
    };
    if (flow.observedAccount !== null) {
      const matches = providerAccounts.filter((candidate) => sameSignInAccount(candidate.account, flow.observedAccount));
      addAccount(matches.length === 1 ? matches[0]!.account : flow.observedAccount,
        matches.length === 1 ? matches[0]!.entry : null, 'observed');
    }
    if (flow.chosen?.provider === provider && flow.chosen.account !== null) {
      addAccount(flow.chosen.account, discoverable(flow.chosen.entry), 'chosen');
    }
    if (flow.usedAccount !== null) addAccount(flow.usedAccount, discoverable(flow.usedEntry), 'used');
    for (const credential of targets.credentials) {
      if (credential.signIn.status === 'recognized' && credential.signIn.binding.provider === provider
        && credential.signIn.binding.account !== null) {
        addAccount(credential.signIn.binding.account, discoverable(credential.signIn.binding.entry), 'saved');
      }
    }
    const vaultAccounts = [...providerAccounts]
      .filter((candidate) => candidate.account.length <= 256)
      .sort((left, right) => left.account.localeCompare(right.account));
    for (const candidate of vaultAccounts) addAccount(candidate.account, candidate.entry, 'vault');
    addAccount(null, null, 'none');
    const defaultAccountId = preferred === null ? null
      : [...accounts.entries()].find(([, value]) => sameSignInAccount(value.account, preferred))?.[0] ?? null;

    const targetMap = new Map<string, SignInWriteTarget>();
    const targetViews: SignInTargetOption[] = [];
    // Create targets come first in the budget so a new record is always possible; updates fill the rest.
    const createVaults = targets.vaults.slice(0, MAX_CREATE_TARGETS);
    const updateBudget = MAX_SIGN_IN_PROMPT_TARGETS - createVaults.length;
    const uniqueTargets = targets.credentials.filter((candidate, index, all) => all.findIndex(other => other.vaultId === candidate.vaultId && other.entryId === candidate.entryId) === index);
    for (const credential of (targets.writable ? uniqueTargets : []).slice(0, updateBudget)) {
      if (credential.signIn.status === 'unrecognized' || credential.signIn.status === 'ambiguous') continue;
      const id = this.createId();
      targetMap.set(id, { action: 'update', vaultId: credential.vaultId, entryId: credential.entryId, revision: credential.revision });
      targetViews.push({ id, action: 'update', vaultLabel: credential.vaultLabel,
        ...(credential.icon ? { icon: credential.icon } : {}), ...(credential.color ? { color: credential.color } : {}),
        label: credential.username ? `${credential.label} (${credential.username})` : credential.label,
        current: null });
    }
    let defaultTargetId: string | null = targetViews.length === 1 ? targetViews[0]!.id : null;
    const hasExistingTargets = targetViews.length > 0;
    const defaultVault = createVaults.filter(vault => vault.isDefault);
    for (const vault of createVaults) {
      const id = this.createId();
      targetMap.set(id, { action: 'create', vaultId: vault.vaultId });
      targetViews.push({ id, action: 'create', label: site, vaultLabel: vault.label, current: null });
      // Existing matches take precedence over the default writable Vault.
      if (!hasExistingTargets && (createVaults.length === 1 || defaultVault.length === 1 && vault === defaultVault[0])) defaultTargetId = id;
    }
    if (targetViews.length === 1) defaultTargetId = targetViews[0]!.id;
    const view: SignInPrompt = { id: this.createId(), site, provider, state: 'ready', accounts: accountViews,
      notice: { kind: 'credential', site, name: site, detail: confirmed ?? '' },
      targets: targetViews, defaultAccountId, defaultTargetId };
    flow.prompt = { view, accounts, targets: targetMap, documentId: source.documentId,
      browserDocumentId: captureDocumentKey(source) };
    flow.error = false;
    return view;
  }

  private async confirm(command: Extract<FederatedSignInCommand, { type: 'confirm' }>, source: SignInSource, entryName?: string, operationAuthorized?: () => Promise<boolean>,
    manualAccount?: string): Promise<FederatedSignInResult> {
    const flow = this.flows.get(source.tabId);
    const stored = flow?.prompt;
    if (flow === undefined || stored === undefined || stored === null || stored.view.id !== command.promptId
      || stored.browserDocumentId !== captureDocumentKey(source) || stored.documentId !== source.documentId
      || !this.sameService(source.url, flow) || flow.provider === null) return { status: 'stale' };
    if (manualAccount === undefined && !stored.accounts.has(command.accountId) || !stored.targets.has(command.targetId)) return { status: 'stale' };
    const session = await this.deps.getSession();
    if (!session?.unlocked) return { status: 'prompt', prompt: await this.prompt(source) };
    const chosenAccount = manualAccount === undefined ? stored.accounts.get(command.accountId)!
      : { account: normalizeSignInAccount(manualAccount), entry: null };
    const binding: SignInBinding = { provider: flow.provider, account: chosenAccount.account, entry: chosenAccount.entry };
    const stillAuthorized = async () => (!operationAuthorized || await operationAuthorized()) && (await this.deps.getSession())?.generation === session.generation
      && this.flows.get(source.tabId) === flow && await this.deps.isCurrentDocument(source);
    try {
      if (!await stillAuthorized()) return { status: 'stale' };
      const saved = await this.deps.save(flow.serviceOrigin, stored.targets.get(command.targetId)!, binding,
        SIGN_IN_FIELD_LABELS[command.locale], stillAuthorized, ...(entryName === undefined ? [] : [entryName]));
      if (this.flows.get(source.tabId) === flow) this.flows.delete(source.tabId);
      return { status: 'saved', action: saved.action, ...(saved.vaultId && saved.entryId ? { vaultId: saved.vaultId, entryId: saved.entryId } : {}) };
    } catch {
      if (this.flows.get(source.tabId) !== flow) return { status: 'stale' };
      // A conflict or failure invalidates opaque targets; the next view is rebuilt from fresh state.
      flow.prompt = null;
      let view = await this.prompt(source);
      const rebuilt = flow.prompt as StoredPrompt | null;
      const previousTarget = stored.targets.get(command.targetId)!;
      if (view && rebuilt) {
        const defaultTargetId = [...rebuilt.targets].find(([, target]) => target.action === previousTarget.action && target.vaultId === previousTarget.vaultId
          && (target.action === 'create' || previousTarget.action === 'update' && target.entryId === previousTarget.entryId))?.[0] ?? null;
        const defaultAccountId = [...rebuilt.accounts].find(([, account]) => sameSignInAccount(account.account, chosenAccount.account)
          && sameSignInEntry(account.entry, chosenAccount.entry))?.[0] ?? null;
        view = { ...view, defaultTargetId, defaultAccountId };
      }
      flow.error = view !== null;
      return { status: 'prompt', prompt: view === null ? null : { ...view, error: 'save-failed' } };
    }
  }
}
