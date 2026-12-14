import { ServerSettings } from "../popup/screens/ServerSettings";
import { useCallback, useEffect, useMemo, useState } from "react";

import brandLogoUrl from "../../icons/logo-source.png";
import type { SessionStatus } from "../background/session/types";
import { extensionBuildTarget, type ExtensionBuildTarget } from "@shared/config/build-target";
import { webAppUrl, configuredPanelUrl } from "@shared/config/web-app";
import { registrableDomain } from "@shared/security/domain";
import { useI18n, type Translate, type TranslationKey } from "../popup/i18n";
import {
  createPasswordManagerOnboardingClient,
  extensionManagerHelpUrl,
  type PasswordManagerOnboardingClient,
} from "../popup/onboarding/client";
import {
  usePopupPreferences,
  type LanguagePreference,
  type ThemePreference,
} from "../popup/preferences";
import { createSessionClient, type SessionClient } from "../popup/session/client";
import { createPanelConnectClient, type PanelConnectClient } from "./panel-connect";

type OnboardingStep = 0 | 1 | 2;

type FooterLink = Readonly<{
  label: TranslationKey;
  url: string | null;
}>;

const publicBuildEnv = import.meta.env as unknown as Record<string, string | undefined>;
const footerWebAppUrl = validatedPublicHttpsUrl(publicBuildEnv["VITE_WEB_APP_URL"]);
const landingPageUrl = validatedPublicHttpsUrl(publicBuildEnv["VITE_LANDING_PAGE_URL"]) ?? "https://palladin.io";
const appStoreUrl = validatedPublicHttpsUrl(publicBuildEnv["VITE_APP_STORE_URL"]);
const googlePlayUrl = validatedPublicHttpsUrl(publicBuildEnv["VITE_GOOGLE_PLAY_URL"]);
const POPUP_PAGE_PATH = "src/popup/index.html";
type GlyphName = "pin" | "account" | "import" | "shield" | "check" | "arrow" | "server" | "theme";

interface BrowserActions {
  openExtension(): Promise<void>;
  openExternal(url: string): Promise<void>;
  openWebPanel(path: string): Promise<void>;
}

export interface ExtensionSurfaceBrowserApi {
  openPopup?: () => Promise<void>;
  getUrl(path: string): string;
  openTab(options: chrome.tabs.CreateProperties): Promise<unknown>;
}

export interface OnboardingAppProps {
  target?: ExtensionBuildTarget;
  sessionClient?: Pick<SessionClient, "getStatus">;
  onboardingClient?: Pick<PasswordManagerOnboardingClient, "openExtensionManager">;
  browserActions?: BrowserActions;
  panelConnectClient?: PanelConnectClient;
}

const STEPS: ReadonlyArray<{
  readonly shortTitle: TranslationKey;
}> = [
  { shortTitle: "onboarding.page.pin.short" },
  { shortTitle: "onboarding.page.account.short" },
  { shortTitle: "onboarding.page.import.short" },
];

export function OnboardingApp({
  target = extensionBuildTarget,
  sessionClient,
  onboardingClient,
  browserActions,
  panelConnectClient,
}: OnboardingAppProps): React.JSX.Element {
  const { t } = useI18n();
  const preferences = usePopupPreferences();
  const sessions = useMemo(() => sessionClient ?? createSessionClient(), [sessionClient]);
  const onboarding = useMemo(
    () => onboardingClient ?? createPasswordManagerOnboardingClient(target),
    [onboardingClient, target],
  );
  const browser = useMemo(() => browserActions ?? createBrowserActions(), [browserActions]);
  const panelConnect = useMemo(() => panelConnectClient ?? createPanelConnectClient(), [panelConnectClient]);
  const [step, setStep] = useState<OnboardingStep>(0);
  const [furthestStep, setFurthestStep] = useState<OnboardingStep>(0);
  const [sessionStatus, setSessionStatus] = useState<SessionStatus | "unavailable">("unavailable");
  const [actionError, setActionError] = useState("");
  const [finished, setFinished] = useState(false);
  const [connectState, setConnectState] = useState<PanelConnectState>("idle");

  const refreshSession = useCallback(async (): Promise<void> => {
    try {
      setSessionStatus(await sessions.getStatus());
    } catch {
      setSessionStatus("unavailable");
    }
  }, [sessions]);

  useEffect(() => {
    void refreshSession();
    const onFocus = (): void => { void refreshSession(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshSession]);

  function goToStep(next: OnboardingStep): void {
    setStep(next);
    setFurthestStep((current) => Math.max(current, next) as OnboardingStep);
    setActionError("");
  }

  async function openExtension(): Promise<void> {
    setActionError("");
    try {
      // Browser-owned popup APIs require the call to stay within the original
      // user gesture. Do not await storage or any other work before this call.
      await browser.openExtension();
    } catch {
      setActionError(t("onboarding.page.account.openError"));
    }
  }

  async function openPanel(path: string): Promise<void> {
    setActionError("");
    try {
      await browser.openWebPanel(path);
    } catch {
      setActionError(t("onboarding.page.panelOpenError"));
    }
  }

  async function openExtensionManager(): Promise<void> {
    try {
      await onboarding.openExtensionManager();
    } catch {
      await browser.openExternal(extensionManagerHelpUrl(target));
    }
  }

  function finish(): void {
    setFinished(true);
  }

  if (finished) {
    return (
      <main className="onboarding onboarding--complete">
        <TopBar compact preferences={preferences} />
        <section className="completion" data-connect={connectState} aria-labelledby="completion-title">
          <div className="completion-emblem" aria-hidden="true">
            <span className="connect-orbit connect-orbit--outer" />
            <span className="connect-orbit connect-orbit--inner" />
            <img className="completion-logo" src={brandLogoUrl} alt="" />
          </div>
          <h1 id="completion-title" aria-label="Palladin.io">
            Palladin<span className="completion-title__domain">.io</span>
          </h1>
          {sessionStatus === "signed-out" || connectState !== "idle" ? (
            <PanelConnect
              t={t}
              client={panelConnect}
              onStateChange={setConnectState}
              onOpenExtension={openExtension}
              onOpenPanel={() => openPanel("/")}
            />
          ) : (
            <div className="completion-actions">
              <button className="button button--accent" type="button" onClick={() => void openExtension()}>
                {t("onboarding.page.complete.open")}
                <Glyph name="arrow" />
              </button>
            </div>
          )}
          {actionError ? <p className="inline-feedback inline-feedback--error" role="alert">{actionError}</p> : null}
        </section>
        <OnboardingFooter t={t} />
      </main>
    );
  }

  return (
    <main className="onboarding">
      <TopBar preferences={preferences} />
      <div className="onboarding-shell">
        <header className="hero">
          <h1>{t("onboarding.page.title")}</h1>
          <p>{t("onboarding.page.subtitle")}</p>
        </header>

        <div className="onboarding-panel">
          <nav className="stepper" aria-label={t("onboarding.page.progressLabel")}>
            <ol>
              {STEPS.map((item, index) => {
                const isCurrent = step === index;
                const isDone = index < step || index < furthestStep;
                return (
                  <li key={item.shortTitle} className={isCurrent ? "is-current" : isDone ? "is-done" : ""}>
                    <button
                      type="button"
                      aria-current={isCurrent ? "step" : undefined}
                      aria-label={`${t("onboarding.page.step", { current: index + 1, total: STEPS.length })}: ${t(item.shortTitle)}`}
                      onClick={() => goToStep(index as OnboardingStep)}
                    >
                      <span className="stepper__index" aria-hidden="true">
                        {String(index + 1).padStart(2, "0")}
                      </span>
                      <span className="stepper__copy">
                        <strong>{t(item.shortTitle)}</strong>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </nav>

          <section className="stage" aria-labelledby="stage-title">
            <div className="stage__content">
              {step === 0 ? (
                <PinStep
                  target={target}
                  t={t}
                  onOpenManager={openExtensionManager}
                  onContinue={() => goToStep(1)}
                />
              ) : step === 1 ? (
                <AccountStep
                  t={t}
                  status={sessionStatus}
                  onServerChanged={refreshSession}
                  onOpenExtension={openExtension}
                  onBack={() => goToStep(0)}
                  onContinue={() => goToStep(2)}
                />
              ) : (
                <ImportStep
                  t={t}
                  onOpenPanel={() => openPanel("/vaults?intent=import")}
                  onBack={() => goToStep(1)}
                  onFinish={finish}
                />
              )}
              {actionError ? <p className="inline-feedback inline-feedback--error" role="alert">{actionError}</p> : null}
            </div>
            <StepVisual
              step={step}
              t={t}
              connected={sessionStatus === "locked" || sessionStatus === "unlocked"}
            />
          </section>
        </div>
      </div>
      <OnboardingFooter t={t} />
    </main>
  );
}

export function validatedPublicHttpsUrl(value: string | undefined): string | null {
  const candidate = value?.trim();
  if (!candidate) return null;

  try {
    const url = new URL(candidate);
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && registrableDomain(url.hostname) !== null
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function OnboardingFooter({ t }: { t: Translate }): React.JSX.Element {
  const links: ReadonlyArray<FooterLink> = [
    { label: "onboarding.page.footer.webPanel", url: footerWebAppUrl },
    { label: "onboarding.page.footer.landing", url: landingPageUrl },
    { label: "onboarding.page.footer.appStore", url: appStoreUrl },
    { label: "onboarding.page.footer.googlePlay", url: googlePlayUrl },
  ];

  return (
    <footer className="onboarding-footer">
      <div className="onboarding-footer__inner">
        <a className="onboarding-footer__brand" href={landingPageUrl} target="_blank" rel="noreferrer">
          <img src={brandLogoUrl} alt="" aria-hidden="true" />
          <span>Palladin<span>.io</span></span>
        </a>
        <span className="onboarding-footer__tagline">{t("onboarding.page.footerEncryption")}</span>
        <nav className="onboarding-footer__links" aria-label={t("onboarding.page.footer.navigationLabel")}>
          {links.map((link) => link.url ? (
            <a key={link.label} href={link.url} target="_blank" rel="noreferrer">{t(link.label)}</a>
          ) : (
            <span key={link.label} aria-disabled="true" title={t("onboarding.page.footer.comingSoon")}>
              {t(link.label)}
            </span>
          ))}
        </nav>
        <span className="onboarding-footer__copy">
          © {new Date().getFullYear()} Palladin
        </span>
      </div>
    </footer>
  );
}

type PanelConnectState = "idle" | "connecting" | "connected" | "unavailable" | "failed";

function PanelConnect({
  t,
  client,
  onStateChange,
  onOpenExtension,
  onOpenPanel,
}: {
  t: Translate;
  client: PanelConnectClient;
  onStateChange(state: PanelConnectState): void;
  onOpenExtension(): Promise<void>;
  onOpenPanel(): Promise<void>;
}): React.JSX.Element {
  const [state, setState] = useState<PanelConnectState>("connecting");
  const [email, setEmail] = useState("");

  const connect = useCallback(async (): Promise<void> => {
    setState("connecting");
    try {
      const result = await client.connect();
      if (result.status === "connected") {
        setEmail(result.email);
        setState("connected");
      } else {
        setState("unavailable");
      }
    } catch {
      setState("failed");
    }
  }, [client]);

  useEffect(() => { void connect(); }, [connect]);
  useEffect(() => onStateChange(state), [state, onStateChange]);
  useEffect(() => {
    if (state !== "unavailable") return;
    return client.onPanelAvailable(() => void connect());
  }, [client, connect, state]);

  async function disconnect(): Promise<void> {
    await client.disconnect();
    setState("unavailable");
  }

  if (state === "connecting") {
    return <p className="completion-status" role="status">{t("onboarding.page.connect.connecting")}</p>;
  }
  if (state === "connected") {
    return (
      <>
        <p className="completion-status" role="status">
          {t("onboarding.page.connect.connectedAs")} <strong>{email}</strong>
        </p>
        <div className="completion-actions">
          <button className="button button--subtle" type="button" onClick={() => void disconnect()}>
            {t("onboarding.page.connect.notMine")}
          </button>
          <button className="button button--accent" type="button" onClick={() => void onOpenExtension()}>
            {t("onboarding.page.complete.open")}
            <Glyph name="arrow" />
          </button>
        </div>
      </>
    );
  }
  return (
    <>
      <div className="completion-actions">
        <button className="button button--subtle" type="button" onClick={() => void onOpenExtension()}>
          {t("onboarding.page.connect.signIn")}
        </button>
        {state === "failed" ? (
          <button className="button button--accent" type="button" onClick={() => void connect()}>
            {t("onboarding.page.connect.retry")}
          </button>
        ) : (
          <button className="button button--accent" type="button" onClick={() => void onOpenPanel()}>
            {t("onboarding.page.connect.openPanel")}
            <Glyph name="arrow" />
          </button>
        )}
      </div>
      {state === "failed" ? (
        <p className="inline-feedback inline-feedback--error" role="alert">{t("onboarding.page.connect.failed")}</p>
      ) : null}
    </>
  );
}

function TopBar({
  preferences,
  compact = false,
}: {
  preferences: ReturnType<typeof usePopupPreferences>;
  compact?: boolean;
}): React.JSX.Element {
  const { t } = useI18n();
  const themes: ReadonlyArray<{ value: ThemePreference; icon: string; label: TranslationKey }> = [
    { value: "system", icon: "◐", label: "settings.theme.system" },
    { value: "light", icon: "☼", label: "settings.theme.light" },
    { value: "dark", icon: "☾", label: "settings.theme.dark" },
  ];
  return (
    <header className={`topbar${compact ? " topbar--compact" : ""}`}>
      <a className="onboarding-brand" href={webAppUrl} target="_blank" rel="noreferrer" aria-label="Palladin.io">
        <img src={brandLogoUrl} alt="" aria-hidden="true" />
        <span>Palladin<span>.io</span></span>
      </a>
      <div className="topbar__controls">
        <label className="language-control">
          <span className="sr-only">{t("settings.language")}</span>
          <select
            value={preferences.language}
            aria-label={t("settings.language")}
            onChange={(event) => void preferences.setLanguage(event.target.value as LanguagePreference)}
          >
            <option value="system">{t("settings.language.system")}</option>
            <option value="en">EN</option>
            <option value="pl">PL</option>
          </select>
        </label>
        <div className="theme-control" role="group" aria-label={t("settings.theme")}>
          {themes.map((item) => (
            <button
              key={item.value}
              type="button"
              className={preferences.theme === item.value ? "is-active" : ""}
              aria-label={t(item.label)}
              aria-pressed={preferences.theme === item.value}
              onClick={() => void preferences.setTheme(item.value)}
            >
              <span aria-hidden="true">{item.icon}</span>
            </button>
          ))}
        </div>
      </div>
    </header>
  );
}

function PinStep({
  target,
  t,
  onOpenManager,
  onContinue,
}: {
  target: ExtensionBuildTarget;
  t: Translate;
  onOpenManager(): Promise<void>;
  onContinue(): void;
}): React.JSX.Element {
  const instructionKeys = pinInstructionKeys(target);
  const [error, setError] = useState("");
  async function openManager(): Promise<void> {
    setError("");
    try {
      await onOpenManager();
    } catch {
      setError(t("onboarding.managers.openError"));
    }
  }
  return (
    <div className="step-copy step-enter">
      <span className="stage__eyebrow">{t("onboarding.page.step", { current: 1, total: 3 })}</span>
      <h2 id="stage-title">{t("onboarding.page.pin.title")}</h2>
      <p className="stage__lead">{t("onboarding.page.pin.subtitle")}</p>
      <ol className="instruction-list">
        {instructionKeys.map((key, index) => (
          <li key={key}>
            <span>{String(index + 1).padStart(2, "0")}</span>
            <p>{t(key)}</p>
          </li>
        ))}
      </ol>
      {error ? <p className="inline-feedback inline-feedback--error" role="alert">{error}</p> : null}
      <div className="stage__actions">
        <button className="button button--subtle" type="button" onClick={() => void openManager()}>
          {t("onboarding.managers.openExtensions")}
        </button>
        <button className="button button--accent" type="button" onClick={onContinue}>
          {t("onboarding.page.continue")}
          <Glyph name="arrow" />
        </button>
      </div>
    </div>
  );
}

function AccountStep({
  t,
  status,
  onServerChanged,
  onOpenExtension,
  onBack,
  onContinue,
}: {
  t: Translate;
  status: SessionStatus | "unavailable";
  onServerChanged(): Promise<void>;
  onOpenExtension(): Promise<void>;
  onBack(): void;
  onContinue(): void;
}): React.JSX.Element {
  const connected = status === "locked" || status === "unlocked";
  return (
    <div className="step-copy step-enter">
      <span className="stage__eyebrow">{t("onboarding.page.step", { current: 2, total: 3 })}</span>
      <h2 id="stage-title">{t("onboarding.page.account.title")}</h2>
      <p className="stage__lead">{t("onboarding.page.account.subtitle")}</p>
      <div className="account-settings">
        <div className={`connection-status${connected ? " is-connected" : ""}`} role="status">
          <span className="account-setting__icon"><Glyph name={connected ? "check" : "account"} /></span>
          <div>
            <strong>{t(connected ? "onboarding.page.account.connected" : "onboarding.page.account.notConnected")}</strong>
            <p>{t(connected ? "onboarding.page.account.connectedHint" : "onboarding.page.account.notConnectedHint")}</p>
          </div>
        </div>
        <ServerSetup t={t} onChanged={onServerChanged} />
      </div>
      <div className="account-actions">
        <button className="button button--subtle" type="button" onClick={() => void onOpenExtension()}>
          {t(connected ? "onboarding.page.account.open" : "onboarding.page.account.connect")}
          <Glyph name="arrow" />
        </button>
      </div>
      <div className="stage__actions stage__actions--split">
        <button className="button button--ghost" type="button" onClick={onBack}>{t("common.back")}</button>
        <button className="button button--accent" type="button" onClick={onContinue}>
          {t("onboarding.page.continue")}
          <Glyph name="arrow" />
        </button>
      </div>
    </div>
  );
}

function ServerSetup({ t, onChanged }: { t: Translate; onChanged(): Promise<void> }): React.JSX.Element {
  const [enabled, setEnabled] = useState(false);
  return <div className={`server-setup${enabled ? " is-open" : ""}`}>
    <div className="server-setup__heading">
      <span className="account-setting__icon"><Glyph name="server" /></span>
      <div><strong>{t("onboarding.page.server.title")}</strong><p>{t("onboarding.page.server.subtitle")}</p></div>
      <button type="button" role="switch" aria-checked={enabled} aria-label={t("onboarding.page.server.toggle")}
        className="switch" onClick={() => setEnabled(value => !value)}><span /></button>
    </div>
    {enabled && <ServerSettings onChanged={() => void onChanged()} embedded />}
  </div>;
}

function ImportStep({
  t,
  onOpenPanel,
  onBack,
  onFinish,
}: {
  t: Translate;
  onOpenPanel(): Promise<void>;
  onBack(): void;
  onFinish(): void;
}): React.JSX.Element {
  return (
    <div className="step-copy step-copy--import step-enter">
      <span className="stage__eyebrow">{t("onboarding.page.step", { current: 3, total: 3 })}</span>
      <h2 id="stage-title">{t("onboarding.page.import.title")}</h2>
      <p className="stage__lead">{t("onboarding.page.import.subtitle")}</p>
      <div className="import-panel">
        <div>
          <strong>{t("onboarding.page.import.panelTitle")}</strong>
          <p>{t("onboarding.page.import.panelSubtitle")}</p>
        </div>
        <button className="button button--subtle" type="button" onClick={() => void onOpenPanel()}>
          {t("onboarding.page.import.openPanel")}
          <Glyph name="arrow" />
        </button>
      </div>
      <p className="local-encryption-note"><Glyph name="shield" />{t("onboarding.page.import.security")}</p>
      <div className="stage__actions stage__actions--split">
        <button className="button button--ghost" type="button" onClick={onBack}>{t("common.back")}</button>
        <button className="button button--accent" type="button" onClick={onFinish}>
          {t("onboarding.page.finish")}
          <Glyph name="check" />
        </button>
      </div>
    </div>
  );
}

function StepVisual({
  step,
  t,
  connected,
}: {
  step: OnboardingStep;
  t: Translate;
  connected: boolean;
}): React.JSX.Element {
  return (
    <div className={`step-visual step-visual--${step + 1}`} aria-hidden="true">
      <div className="step-visual__glow" />
      {step === 0 ? (
        <div className="browser-visual">
          <div className="browser-visual__bar">
            <span /><span /><span />
            <div className="browser-visual__address" />
            <div className="browser-visual__extension"><Glyph name="pin" /></div>
          </div>
          <div className="browser-visual__body">
            <div className="browser-visual__hint"><span>1</span>{t("onboarding.page.visual.extensions")}</div>
            <div className="extension-menu-card">
              <div className="extension-menu-card__brand">
                <img src={brandLogoUrl} alt="" />
                <strong>Palladin.io</strong>
              </div>
              <span className="pin-button"><Glyph name="pin" /></span>
            </div>
            <div className="browser-visual__hint browser-visual__hint--last"><span>2</span>{t("onboarding.page.visual.pin")}</div>
          </div>
        </div>
      ) : step === 1 ? (
        <div className={`account-visual${connected ? " is-connected" : ""}`}>
          <div className="secure-orbit secure-orbit--outer" />
          <div className="secure-orbit secure-orbit--inner" />
          <div className="account-visual__logo"><img src={brandLogoUrl} alt="" /></div>
          <div className="account-card account-card--top"><Glyph name="shield" /><span>{t("onboarding.page.visual.encrypted")}</span></div>
          <div className={`account-card account-card--bottom${connected ? " is-connected" : ""}`}>
            <Glyph name={connected ? "check" : "account"} />
            <span>{t(connected ? "onboarding.page.visual.connected" : "onboarding.page.visual.notConnected")}</span>
          </div>
        </div>
      ) : (
        <div className="import-visual">
          <div className="import-source import-source--one">••••••••</div>
          <div className="import-source import-source--two">••••••••</div>
          <div className="import-source import-source--three">••••••••</div>
          <div className="import-flow"><Glyph name="arrow" /></div>
          <div className="vault-card">
            <span><Glyph name="shield" /></span>
            <strong>{t("onboarding.page.visual.vault")}</strong>
            <small>{t("onboarding.page.visual.local")}</small>
          </div>
        </div>
      )}
    </div>
  );
}

function pinInstructionKeys(target: ExtensionBuildTarget): TranslationKey[] {
  switch (target) {
    case "firefox":
      return [
        "onboarding.page.pin.firefox.one",
        "onboarding.page.pin.firefox.two",
        "onboarding.page.pin.firefox.three",
      ];
    case "safari":
      return [
        "onboarding.page.pin.safari.one",
        "onboarding.page.pin.safari.two",
        "onboarding.page.pin.safari.three",
      ];
    case "chromium":
      return [
        "onboarding.page.pin.chromium.one",
        "onboarding.page.pin.chromium.two",
        "onboarding.page.pin.chromium.three",
      ];
  }
}



function createBrowserActions(): BrowserActions {
  return {
    async openExtension() {
      await openExtensionSurface();
    },
    async openExternal(url) {
      if (typeof chrome !== "undefined" && chrome.tabs?.create) {
        await chrome.tabs.create({ url, active: true });
        return;
      }
      window.open(url, "_blank", "noopener,noreferrer");
    },
    async openWebPanel(path) {
      const url = await configuredPanelUrl(path);
      if (typeof chrome !== "undefined" && chrome.tabs?.create) {
        await chrome.tabs.create({ url, active: true });
        return;
      }
      window.open(url, "_blank", "noopener,noreferrer");
    },
  };
}

export async function openExtensionSurface(
  api: ExtensionSurfaceBrowserApi | null = extensionSurfaceBrowserApi(),
): Promise<void> {
  if (api === null) throw new Error("extension action unavailable");

  if (api.openPopup) {
    try {
      await api.openPopup();
      return;
    } catch {
      // Chrome 116-126 exposes openPopup only to policy-installed extensions.
      // Fall through to the extension-owned tab for ordinary installations.
    }
  }

  await api.openTab({ url: api.getUrl(POPUP_PAGE_PATH), active: true });
}

function extensionSurfaceBrowserApi(): ExtensionSurfaceBrowserApi | null {
  if (typeof chrome === "undefined" || !chrome.runtime?.getURL || !chrome.tabs?.create) {
    return null;
  }

  return {
    ...(chrome.action?.openPopup ? { openPopup: () => chrome.action.openPopup() } : {}),
    getUrl: (path) => chrome.runtime.getURL(path),
    openTab: (options) => chrome.tabs.create(options),
  };
}

function Glyph({ name }: { name: GlyphName }): React.JSX.Element {
  const paths: Record<GlyphName, React.JSX.Element> = {
    pin: <><path d="M9 3h6l-1 5 3 3v2H7v-2l3-3-1-5Z" /><path d="M12 13v8" /></>,
    account: <><circle cx="12" cy="8" r="4" /><path d="M4.5 21a7.5 7.5 0 0 1 15 0" /></>,
    import: <><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 21h14" /></>,
    shield: <path d="M12 3 5 6v5c0 4.8 2.8 8.1 7 10 4.2-1.9 7-5.2 7-10V6l-7-3Z" />,
    check: <path d="m5 12 4 4L19 6" />,
    arrow: <><path d="M5 12h14" /><path d="m14 7 5 5-5 5" /></>,
    server: <><rect x="4" y="4" width="16" height="6" rx="2" /><rect x="4" y="14" width="16" height="6" rx="2" /><path d="M8 7h.01M8 17h.01" /></>,
    theme: <path d="M12 3a9 9 0 1 0 9 9c-5 2-10-3-9-9Z" />,
  };
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}
