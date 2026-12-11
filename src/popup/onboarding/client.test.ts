import { describe, expect, it, vi } from "vitest";

import {
  createPasswordManagerOnboardingClient,
  extensionManagerHelpUrl,
  type PasswordManagerOnboardingBrowserApi,
} from "./client";

function browserApi(): PasswordManagerOnboardingBrowserApi & {
  readonly openTab: ReturnType<typeof vi.fn>;
} {
  return { openTab: vi.fn(async () => undefined) };
}

describe("password-manager onboarding client", () => {
  it("opens browser-owned extension settings without installed-extension access", async () => {
    const api = browserApi();
    const client = createPasswordManagerOnboardingClient("chromium", api);

    await client.openExtensionManager();

    expect(api.openTab).toHaveBeenCalledExactlyOnceWith("chrome://extensions/");
  });

  it("falls back to public help when an internal browser page is blocked", async () => {
    const api = browserApi();
    api.openTab.mockRejectedValueOnce(new Error("blocked"));
    const client = createPasswordManagerOnboardingClient("firefox", api);

    await client.openExtensionManager();

    expect(api.openTab).toHaveBeenNthCalledWith(1, "about:addons");
    expect(api.openTab).toHaveBeenNthCalledWith(
      2,
      "https://support.mozilla.org/kb/disable-or-remove-add-ons",
    );
  });

  it("exposes the public extension-manager help link for standalone onboarding", () => {
    expect(extensionManagerHelpUrl("chromium"))
      .toBe("https://support.google.com/chrome_webstore/answer/2664769");
  });
});
