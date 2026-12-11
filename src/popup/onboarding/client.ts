import type { ExtensionBuildTarget } from "@shared/config/build-target";
import { extensionBuildTarget } from "@shared/config/build-target";

export interface PasswordManagerOnboardingClient {
  openExtensionManager(): Promise<void>;
}

export interface PasswordManagerOnboardingBrowserApi {
  openTab(url: string): Promise<void>;
}

type ExtensionManagerLinks = readonly [primary: string, fallback: string];

export function createPasswordManagerOnboardingClient(
  target: ExtensionBuildTarget = extensionBuildTarget,
  api: PasswordManagerOnboardingBrowserApi | null = browserApi(),
): PasswordManagerOnboardingClient {
  const [primary, fallback] = extensionManagerLinks(target);
  return {
    async openExtensionManager() {
      if (api === null) throw new Error("browser tabs unavailable");
      try {
        await api.openTab(primary);
      } catch {
        await api.openTab(fallback);
      }
    },
  };
}

function extensionManagerLinks(target: ExtensionBuildTarget): ExtensionManagerLinks {
  switch (target) {
    case "chromium":
      return ["chrome://extensions/", "https://support.google.com/chrome_webstore/answer/2664769"];
    case "firefox":
      return ["about:addons", "https://support.mozilla.org/kb/disable-or-remove-add-ons"];
    case "safari":
      return [
        "https://support.apple.com/guide/safari/use-safari-extensions-sfri32508/mac",
        "https://support.apple.com/guide/safari/customize-your-browsing-experience-sfri1e46e8e0/mac",
      ];
  }
}

export function extensionManagerHelpUrl(target: ExtensionBuildTarget): string {
  return extensionManagerLinks(target)[1];
}

function browserApi(): PasswordManagerOnboardingBrowserApi | null {
  if (typeof chrome === "undefined" || !chrome.tabs?.create) return null;
  return {
    openTab: async (url) => {
      await chrome.tabs.create({ url });
    },
  };
}
