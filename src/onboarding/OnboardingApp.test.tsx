// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  OnboardingApp,
  openExtensionSurface,
  validatedPublicHttpsUrl,
  type ExtensionSurfaceBrowserApi,
  type OnboardingAppProps,
} from "./OnboardingApp";
import type { PanelConnectView } from "./panel-connect";

function dependencies(status: "signed-out" | "locked" | "unlocked" = "signed-out") {
  return {
    sessionClient: { getStatus: vi.fn(async () => status) },
    onboardingClient: {
      openExtensionManager: vi.fn(async () => undefined),
    },
    browserActions: {
      openExtension: vi.fn(async () => undefined),
      openExternal: vi.fn(async () => undefined),
      openWebPanel: vi.fn(async () => undefined),
    },
    panelConnectClient: {
      subscribe: (listener: (view: PanelConnectView) => void) => { listener({ phase: "idle" }); return () => undefined; },
      retry: vi.fn(),
      disconnect: vi.fn(async () => false),
    },
  };
}

beforeEach(() => {
  vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn(async command => ({ ok: true,
    state: { connections: [], activeApiUrl: null }, apiUrl: command.connection?.apiUrl ?? 'https://api.palladin.io', changed: true })) },
    permissions: { request: vi.fn(async () => true) } });
});

describe("full-page extension onboarding", () => {
  it("accepts only credential-free public HTTPS footer URLs", () => {
    expect(validatedPublicHttpsUrl("https://palladin.io/panel")).toBe("https://palladin.io/panel");
    expect(validatedPublicHttpsUrl("https://team.github.io/palladin")).toBe("https://team.github.io/palladin");
    expect(validatedPublicHttpsUrl("http://localhost:5173")).toBeNull();
    expect(validatedPublicHttpsUrl("https://localhost:5173")).toBeNull();
    expect(validatedPublicHttpsUrl("https://127.0.0.1")).toBeNull();
    expect(validatedPublicHttpsUrl("https://intranet")).toBeNull();
    expect(validatedPublicHttpsUrl("https://user:secret@example.com")).toBeNull();
    expect(validatedPublicHttpsUrl("not a url")).toBeNull();
  });

  it("falls back to an extension-owned tab when the browser cannot open the action popup", async () => {
    const api: ExtensionSurfaceBrowserApi = {
      openPopup: vi.fn(async () => { throw new Error("not available"); }),
      getUrl: (path) => `chrome-extension://palladin/${path}`,
      openTab: vi.fn(async () => undefined),
    };

    await openExtensionSurface(api);

    expect(api.openPopup).toHaveBeenCalledOnce();
    expect(api.openTab).toHaveBeenCalledWith({
      url: "chrome-extension://palladin/src/popup/index.html",
      active: true,
    });
  });

  it("keeps the browser action popup as the preferred handoff", async () => {
    const api: ExtensionSurfaceBrowserApi = {
      openPopup: vi.fn(async () => undefined),
      getUrl: vi.fn(),
      openTab: vi.fn(async () => undefined),
    };

    await openExtensionSurface(api);

    expect(api.openPopup).toHaveBeenCalledOnce();
    expect(api.openTab).not.toHaveBeenCalled();
  });

  it("starts with branded pinning guidance for the current browser", async () => {
    const deps = dependencies();
    render(<OnboardingApp {...deps} target="chromium" />);

    expect(screen.getByRole("heading", { name: "Your passwords, ready where you need them." }))
      .toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Keep Palladin one click away" }))
      .toBeInTheDocument();
    expect(screen.queryByText("Palladin browser extension")).not.toBeInTheDocument();
    expect(screen.queryByText("Zero-knowledge by design")).not.toBeInTheDocument();
    expect(screen.getByText("Find Palladin.io and select the pin icon."))
      .toBeInTheDocument();
    await waitFor(() => expect(deps.sessionClient.getStatus).toHaveBeenCalledOnce());
  });

  it("opens public browser guidance when internal extension settings are blocked", async () => {
    const deps = dependencies();
    deps.onboardingClient.openExtensionManager.mockRejectedValueOnce(new Error("blocked"));
    const user = userEvent.setup();
    render(<OnboardingApp {...deps} target="chromium" />);

    await user.click(screen.getByRole("button", { name: "Manage extensions" }));

    expect(deps.browserActions.openExternal).toHaveBeenCalledWith(
      "https://support.google.com/chrome_webstore/answer/2664769",
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps custom server setup secondary and persists a validated URL", async () => {
    const deps = dependencies();
    const user = userEvent.setup();
    render(<OnboardingApp {...deps} />);

    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("heading", { name: "Connect your Palladin account" }))
      .toBeInTheDocument();
    const accountStatus = screen.getByRole("status");
    expect(accountStatus).toHaveTextContent("No account connected yet");
    expect(accountStatus.querySelector("svg")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toHaveClass("button--accent");
    expect(screen.getByRole("button", { name: "Open sign-in" })).toHaveClass("button--subtle");
    expect(screen.queryByRole("button", { name: "Create account" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("switch", { name: "Use a custom Palladin server" }));
    const input = await screen.findByLabelText("Server URL");
    await user.clear(input);
    await user.type(input, "https://vault.example.com/api/");
    await user.type(screen.getByLabelText("Panel URL"), "https://panel.example.com");
    await user.click(screen.getByRole("button", { name: "Save and activate" }));

    await waitFor(() => {
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "config/connections/save", connection: expect.objectContaining({ apiUrl: "https://vault.example.com/api", webUrl: "https://panel.example.com" }) }));
    });

    vi.mocked(chrome.runtime.sendMessage).mockClear();
    await user.click(screen.getByRole("switch", { name: "Use a custom Palladin server" }));
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "config/connections/save" }));
  });

  it("opens secure sign-in from the account step", async () => {
    const deps = dependencies();
    const user = userEvent.setup();
    render(<OnboardingApp {...deps} />);

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(await screen.findByRole("button", { name: "Open sign-in" }));

    expect(deps.browserActions.openExtension).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("opens import in the web panel and finishes setup", async () => {
    const deps = dependencies("locked");
    const user = userEvent.setup();
    render(<OnboardingApp {...deps} />);

    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Account connected");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    const openPanel = screen.getByRole("button", { name: "Open web panel" });
    const finish = screen.getByRole("button", { name: "Finish setup" });
    expect(openPanel).toHaveClass("button--subtle");
    expect(finish).toHaveClass("button--accent");

    await user.click(openPanel);
    expect(deps.browserActions.openWebPanel).toHaveBeenCalledWith("/vaults?intent=import");

    await user.click(finish);
    expect(await screen.findByRole("heading", { name: "Palladin.io" }))
      .toBeInTheDocument();
    expect(document.querySelector(".completion-logo")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Palladin" })).toBeInTheDocument();
    expect(screen.queryByText("Setup complete")).not.toBeInTheDocument();
    expect(screen.getByText("Web panel")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("App Store")).toHaveAttribute("aria-disabled", "true");
  });
});

describe("panel connection after the tutorial", () => {
  function fakePanelConnect() {
    let listener: ((view: PanelConnectView) => void) | null = null;
    return {
      client: {
        subscribe: vi.fn((next: (view: PanelConnectView) => void) => { listener = next; return () => { listener = null; }; }),
        retry: vi.fn(),
        disconnect: vi.fn(async () => true),
      },
      emit: (view: PanelConnectView) => act(() => listener?.(view)),
    };
  }

  async function finishTutorial(props: Partial<OnboardingAppProps> = {}) {
    const deps = dependencies("signed-out");
    const panel = fakePanelConnect();
    const user = userEvent.setup();
    render(<OnboardingApp {...deps} panelConnectClient={panel.client} target="chromium" {...props} />);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(await screen.findByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Finish setup" }));
    return { deps, panel, user };
  }

  it("connects, shows the account e-mail and disconnects with Not my account", async () => {
    const { panel, user } = await finishTutorial();
    expect(panel.client.subscribe).toHaveBeenCalled();
    expect(screen.getByRole("status")).toHaveTextContent("Connecting to the panel");
    expect(document.querySelector(".completion")).toHaveAttribute("data-connect", "connecting");

    await panel.emit({ phase: "connected", email: "user@example.test" });
    expect(screen.getByRole("status")).toHaveTextContent("Connected as user@example.test");
    await user.click(screen.getByRole("button", { name: "Not my account" }));
    expect(panel.client.disconnect).toHaveBeenCalledOnce();

    await panel.emit({ phase: "unavailable" });
    expect(screen.getByRole("button", { name: "Open the panel" })).toBeInTheDocument();
  });

  it("offers the panel and ordinary sign-in while the panel is unavailable", async () => {
    const { deps, panel, user } = await finishTutorial();
    await panel.emit({ phase: "unavailable" });

    await user.click(screen.getByRole("button", { name: "Open the panel" }));
    expect(deps.browserActions.openWebPanel).toHaveBeenCalledWith("/");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(deps.browserActions.openExtension).toHaveBeenCalledOnce();

    await panel.emit({ phase: "connecting" });
    expect(screen.getByRole("status")).toHaveTextContent("Connecting to the panel");
  });

  it("retries after a failure", async () => {
    const { panel, user } = await finishTutorial();
    await panel.emit({ phase: "failed" });

    expect(screen.getByRole("alert")).toHaveTextContent("Could not connect to the panel");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(panel.client.retry).toHaveBeenCalledOnce();
  });

  it("keeps ordinary completion outside Chromium", async () => {
    const { panel } = await finishTutorial({ target: "firefox" });
    expect(panel.client.subscribe).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Open Palladin" })).toBeInTheDocument();
  });
});
