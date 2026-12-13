// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import type { ServerConfigClient } from "./config/client";
import { PopupSessionError } from "./session/errors";
import type { SessionClient } from "./session/client";
import { sessionChanged } from "@shared/messaging";

type Fake = { [K in keyof SessionClient]: ReturnType<typeof vi.fn> } & SessionClient;

function makeClient(overrides: Partial<SessionClient> = {}): Fake {
  const base: SessionClient = {
    getStatus: vi.fn(async () => "signed-out" as const),
    getCapabilities: vi.fn(async () => ({ runtimeUnlock: false })),
    login: vi.fn(async () => ({ status: "unlocked" }) as const),
    completeTotp: vi.fn(async () => "unlocked" as const),
    cancelTotp: vi.fn(async () => {}),
    unlock: vi.fn(async () => "unlocked" as const),
    lock: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    removeAccount: vi.fn(async () => {}),
    startSecretKeyTransfer: vi.fn(async () => ({ qrPayload: "", sas: "", expiresAt: 0 })),
    pollSecretKeyTransfer: vi.fn(async () => "pending" as const),
    submitSecretKey: vi.fn(async () => {}),
    cancelSecretKey: vi.fn(async () => {}),
    ...overrides,
  };
  return base as Fake;
}

function makeServerConfigClient(): ServerConfigClient {
  return {
    get: vi.fn(async () => ({ apiUrl: "https://api.palladin.io", changed: false })),
    save: vi.fn(async (apiUrl) => ({ apiUrl, changed: true })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('chrome', {
    runtime: {
      getManifest: () => ({ version: "9.8.7" }),
      sendMessage: vi.fn(async (command) => command.type.startsWith('config/connections/') ? ({ ok: true,
        state: { connections: [], activeApiUrl: null }, apiUrl: command.connection?.apiUrl ?? 'https://api.palladin.io', changed: command.type.endsWith('/save') })
        : ({ ok: false, code: 'authentication-required', locallyPaused: false })),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    permissions: { request: vi.fn(async () => true) },
    tabs: {
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  });
});

describe("popup state machine", () => {
  it.each(['popup', 'side-panel'] as const)('opens shared-unlock account settings through the real %s host', async surface => {
    const sendMessage = vi.fn(async (raw: { type: string }) => raw.type === 'shared-unlock-settings/get'
      ? { ok: true, contextId: '11111111-1111-4111-8111-111111111111', sharedUnlockEnabled: true, revision: 1, locallyPaused: false }
      : { ok: false, code: 'unavailable' })
    vi.stubGlobal('chrome', { runtime: {
      getManifest: () => ({ version: "9.8.7" }), sendMessage, onMessage: { addListener: vi.fn(), removeListener: vi.fn() } },
      tabs: { onActivated: { addListener: vi.fn(), removeListener: vi.fn() }, onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } } })
    try {
      const view = render(<App surface={surface} client={makeClient()} serverConfigClient={makeServerConfigClient()} />)
      const user = userEvent.setup()
      await user.click(await screen.findByRole('button', { name: 'Settings' }))
      expect(await screen.findByRole('switch', { name: 'Shared unlock' })).toHaveAttribute('aria-checked', 'true')
      expect(sendMessage).toHaveBeenCalledWith({ type: 'shared-unlock-settings/get' })
      view.unmount()
    } finally { vi.unstubAllGlobals() }
  })
  it("opens settings as a tab without leaving the unlocked surface", async () => {
    render(<App client={makeClient({ getStatus: vi.fn(async () => "unlocked" as const) })}
      serverConfigClient={makeServerConfigClient()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'Settings' }));
    expect(screen.getByRole('main')).toHaveAttribute('data-phase', 'unlocked');
    expect(screen.getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Appearance' })).toBeInTheDocument();
    expect(screen.getByText('Version 9.8.7')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Vault' }));
    expect(screen.getByRole('main')).toHaveAttribute('data-phase', 'unlocked');
  });
  it("removes the account from this browser only after confirmation, then lands on Sign in", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => "unlocked" as const) });
    render(<App client={client} serverConfigClient={makeServerConfigClient()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: 'Settings' }));
    await user.click(screen.getByRole('button', { name: 'Account' }));
    await user.click(screen.getByRole('button', { name: 'Remove account from this browser' }));
    expect(client.removeAccount).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(client.removeAccount).toHaveBeenCalledOnce();
    expect(client.logout).not.toHaveBeenCalled();
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("offers account removal on the locked screen settings but not when signed out", async () => {
    const locked = makeClient({ getStatus: vi.fn(async () => "locked" as const) });
    const { unmount } = render(<App client={locked} serverConfigClient={makeServerConfigClient()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    expect(screen.getByRole('button', { name: 'Account' })).toBeInTheDocument();
    unmount();
    render(<App client={makeClient()} serverConfigClient={makeServerConfigClient()} />);
    await user.click(await screen.findByRole("button", { name: "Settings" }));
    expect(screen.queryByRole('button', { name: 'Account' })).not.toBeInTheDocument();
  });

  it("lands on Sign in when signed-out", async () => {
    render(<App client={makeClient()} />);
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("keeps account creation on the sign-in surface", async () => {
    const onCreateAccount = vi.fn(async () => undefined);
    const user = userEvent.setup();
    render(<App client={makeClient()} onCreateAccount={onCreateAccount} />);

    expect(await screen.findByText("New to Palladin?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(onCreateAccount).toHaveBeenCalledOnce();
  });

  it("opens compact settings sections and expands one section at a time", async () => {
    render(
      <App
        client={makeClient()}
        serverConfigClient={makeServerConfigClient()}
      />,
    );
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Settings" }));
    const appearance = screen.getByRole("button", { name: "Appearance" });
    const server = screen.getByRole("button", { name: "Server URL" });
    expect(appearance).toHaveAttribute("aria-expanded", "false");
    expect(server).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Pair Agent" })).not.toBeInTheDocument();

    await user.click(appearance);
    expect(await screen.findByLabelText("Language")).toBeInTheDocument();
    expect(appearance).toHaveAttribute("aria-expanded", "true");

    await user.click(server);
    expect(await screen.findByLabelText("Server URL")).toBeInTheDocument();
    expect(appearance).toHaveAttribute("aria-expanded", "false");
    expect(server).toHaveAttribute("aria-expanded", "true");

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("opens sign-in on first run because the install page owns the guidance", async () => {
    render(<App client={makeClient()} />);

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "One password manager works best" }))
      .not.toBeInTheDocument();
  });

  it("signs in and shows the unlocked screen", async () => {
    const client = makeClient();
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("heading", { name: "Your vault" })).toBeInTheDocument();
    expect(client.login).toHaveBeenCalledWith("user@palladin.io", "correct horse");
  });

  it("trims the email but never the master password on submit", async () => {
    const client = makeClient();
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "  spaced@palladin.io  ");
    await user.type(screen.getByLabelText("Master password"), "  pad  ");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() =>
      expect(client.login).toHaveBeenCalledWith("spaced@palladin.io", "  pad  "),
    );
  });

  it("asks for the Secret Key, shows the pairing QR and SAS, then finishes the same sign-in", async () => {
    const login = vi.fn()
      .mockResolvedValueOnce({ status: "secret-key-required" as const })
      .mockResolvedValueOnce({ status: "unlocked" as const });
    const client = makeClient({
      login,
      startSecretKeyTransfer: vi.fn(async () => ({
        qrPayload: "palladin-pair:v2:r:AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        sas: "942en-qbszg",
        expiresAt: Date.now() + 300_000,
      })),
      pollSecretKeyTransfer: vi.fn(async () => "ready" as const),
    });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("heading", { name: "Approve this browser" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "One-time code to approve this browser" })).toBeInTheDocument();
    expect(screen.getByTestId("secret-key-sas")).toHaveTextContent("942en-qbszg");
    expect(await screen.findByRole("heading", { name: "Your vault" }, { timeout: 4_000 })).toBeInTheDocument();
    expect(login).toHaveBeenNthCalledWith(2, "user@palladin.io", "correct horse");
  });

  it("rejects a mistyped Secret Key inline and drops the password when leaving the step", async () => {
    const client = makeClient({
      login: vi.fn(async () => ({ status: "secret-key-required" as const })),
      startSecretKeyTransfer: vi.fn(async () => { throw new PopupSessionError("network"); }),
      submitSecretKey: vi.fn(async () => { throw new PopupSessionError("secret-key-invalid"); }),
    });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await user.click(await screen.findByRole("button", { name: "Enter Secret Key from Emergency Kit" }));
    await user.type(screen.getByLabelText("Secret Key"), "PSK2-WRONG");
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/doesn't match your account/);
    expect(client.login).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(client.cancelSecretKey).toHaveBeenCalled();
    expect(screen.getByLabelText("Master password")).toHaveValue("");
  });

  it("does not offer leaving the transfer step while the paired sign-in completes", async () => {
    let finishLogin!: () => void;
    const login = vi.fn()
      .mockResolvedValueOnce({ status: "secret-key-required" as const })
      .mockImplementationOnce(() => new Promise(resolve => { finishLogin = () => resolve({ status: "unlocked" as const }); }));
    const client = makeClient({
      login,
      startSecretKeyTransfer: vi.fn(async () => ({ qrPayload: "palladin-pair:v1:synthetic", sas: "123 456", expiresAt: Date.now() + 300_000 })),
      pollSecretKeyTransfer: vi.fn(async () => "ready" as const),
    });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "correct horse");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(login).toHaveBeenCalledTimes(2), { timeout: 5_000 });

    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Enter Secret Key from Emergency Kit" })).toBeDisabled();
    finishLogin();
  });

  it("shows an inline error and stays on Sign in for a wrong password", async () => {
    const client = makeClient({
      login: vi.fn(async () => {
        throw new PopupSessionError("invalid-credentials");
      }),
    });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/email or master password/i);
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("walks the TOTP second factor: challenge, then verify, and trims the code", async () => {
    const client = makeClient({
      login: vi.fn(async () => ({ status: "totp-required", challengeToken: "chal" }) as const),
    });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "pw with space ");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await user.type(await screen.findByLabelText("Authentication code"), " 123456 ");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByRole("heading", { name: "Your vault" })).toBeInTheDocument();
    // Code is trimmed; the popup does not retain or resend the master password.
    expect(client.completeTotp).toHaveBeenCalledWith("chal", "123456");
  });

  it("shows a rate-limit error and keeps the TOTP challenge retryable", async () => {
    const completeTotp = vi.fn()
      .mockRejectedValueOnce(new PopupSessionError("rate-limited"))
      .mockResolvedValueOnce("unlocked" as const);
    const client = makeClient({
      login: vi.fn(async () => ({ status: "totp-required", challengeToken: "chal" }) as const),
      completeTotp,
    });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await user.type(await screen.findByLabelText("Authentication code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts");
    await user.clear(screen.getByLabelText("Authentication code"));
    await user.type(screen.getByLabelText("Authentication code"), "654321");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByRole("heading", { name: "Your vault" })).toBeInTheDocument();
    expect(completeTotp).toHaveBeenNthCalledWith(1, "chal", "123456");
    expect(completeTotp).toHaveBeenNthCalledWith(2, "chal", "654321");
  });

  it("drops a pending TOTP challenge when the server changes", async () => {
    const client = makeClient({
      login: vi.fn(async () => ({ status: "totp-required", challengeToken: "prod-chal" }) as const),
    });
    render(
      <App
        client={client}
        serverConfigClient={makeServerConfigClient()}
      />,
    );
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), "user@palladin.io");
    await user.type(screen.getByLabelText("Master password"), "pending password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { name: "Enter your code" });

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "Server URL" }));
    await user.clear(await screen.findByLabelText("Server URL"));
    await user.type(screen.getByLabelText("Server URL"), "https://self-host.example.com");
    await user.type(screen.getByLabelText("Panel URL"), "https://panel.example.test");
    await user.click(screen.getByRole("button", { name: "Save and activate" }));
    await waitFor(() => expect(client.getStatus).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: "Back" }));

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.queryByText("pending password")).not.toBeInTheDocument();
    expect(client.completeTotp).not.toHaveBeenCalled();
  });

  it("unlocks a locked session with the master password", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => "locked" as const) });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Master password"), "let me in");
    await user.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByRole("heading", { name: "Your vault" })).toBeInTheDocument();
    expect(client.unlock).toHaveBeenCalledWith("let me in");
  });

  it("signs out directly from a locked session without unlocking", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => "locked" as const) });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.type(await screen.findByLabelText("Master password"), "do not retain");
    await user.click(screen.getByRole("button", { name: "Sign out" }));

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(client.logout).toHaveBeenCalledOnce();
    expect(document.body.innerHTML).not.toContain("do not retain");
    expect(client.unlock).not.toHaveBeenCalled();
  });

  it("hides the biometric button while the runtime can't unlock", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => "locked" as const) });
    render(<App client={client} />);
    await screen.findByRole("button", { name: "Unlock" });
    expect(screen.queryByRole("button", { name: /touch id/i })).not.toBeInTheDocument();
  });

  it("shows the biometric button when the runtime reports it available", async () => {
    const client = makeClient({
      getStatus: vi.fn(async () => "locked" as const),
      getCapabilities: vi.fn(async () => ({ runtimeUnlock: true })),
    });
    render(<App client={client} />);
    expect(await screen.findByRole("button", { name: /touch id/i })).toBeInTheDocument();
  });

  it("locks from the unlocked screen and clears the password field", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => "locked" as const) });
    render(<App client={client} />);
    const user = userEvent.setup();

    // Unlock with a secret, reach the unlocked screen.
    await user.type(await screen.findByLabelText("Master password"), "topsecret");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    await screen.findByRole("heading", { name: "Your vault" });

    // Lock again — the fresh unlock form must not retain the old secret.
    await user.click(screen.getByRole("button", { name: "Lock" }));
    const field = await screen.findByLabelText("Master password");
    expect(field).toHaveValue("");
    expect(document.body.innerHTML).not.toContain("topsecret");
    expect(client.lock).toHaveBeenCalledOnce();
  });

  it("signs out from the unlocked screen back to Sign in", async () => {
    const client = makeClient({ getStatus: vi.fn(async () => "unlocked" as const) });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(client.logout).toHaveBeenCalledOnce();
  });

  it("surfaces an unavailable worker with a retry", async () => {
    const client = makeClient({
      getStatus: vi
        .fn()
        .mockRejectedValueOnce(new PopupSessionError("network"))
        .mockResolvedValue("signed-out"),
    });
    render(<App client={client} />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeInTheDocument();
  });

  it("keeps a persistent side panel in sync with value-free worker lifecycle events", async () => {
    const messageListeners = new Set<(raw: unknown) => void>();
    const removeListener = vi.fn((listener: (raw: unknown) => void) => messageListeners.delete(listener));
    vi.stubGlobal("chrome", {
      runtime: {
        getManifest: () => ({ version: "9.8.7" }),
        onMessage: {
          addListener: vi.fn((listener: (raw: unknown) => void) => {
            messageListeners.add(listener);
          }),
          removeListener,
        },
      },
      tabs: {
        onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    });

    try {
      const { unmount } = render(
        <App
          surface="side-panel"
          client={makeClient({ getStatus: vi.fn(async () => "unlocked" as const) })}
        />,
      );
      expect(await screen.findByRole("heading", { name: "Your vault" })).toBeInTheDocument();

      act(() => messageListeners.forEach(listener => listener(sessionChanged("locked"))));
      expect(await screen.findByRole("heading", { name: "Unlock" })).toBeInTheDocument();
      unmount();
      expect(messageListeners.size).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["popup", "side-panel"] as const)("clears stale %s contents on worker loss and reads the new worker", async surface => {
    let disconnected: (() => void) | undefined;
    let resolveStatus!: (status: "locked") => void;
    const nextStatus = new Promise<"locked">(resolve => { resolveStatus = resolve; });
    const getStatus = vi.fn().mockResolvedValueOnce("unlocked").mockImplementation(() => nextStatus);
    vi.stubGlobal("chrome", {
      runtime: {
        getManifest: () => ({ version: "9.8.7" }),
        id: "synthetic-extension-id",
        connect: vi.fn((options: { name: string }) => ({
          onMessage: { addListener: vi.fn() },
          onDisconnect: { addListener: (listener: () => void) => { if (options.name === "palladin.session-liveness") disconnected = listener; } },
          postMessage: vi.fn(), disconnect: vi.fn(),
        })),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    });
    try {
      const view = render(<App surface={surface} client={makeClient({ getStatus })} />);
      expect(await screen.findByRole("heading", { name: "Your vault" })).toBeInTheDocument();
      await waitFor(() => expect(disconnected).toBeTypeOf("function"));
      act(() => disconnected?.());
      expect(screen.queryByRole("heading", { name: "Your vault" })).not.toBeInTheDocument();
      await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
      await act(async () => resolveStatus("locked"));
      expect(await screen.findByRole("heading", { name: "Unlock" })).toBeInTheDocument();
      view.unmount();
    } finally { vi.unstubAllGlobals(); }
  });

  it("refreshes the side-panel projection only for the active tab", async () => {
    let tabUpdated: ((
      tabId: number,
      changeInfo: chrome.tabs.TabChangeInfo,
      tab: chrome.tabs.Tab,
    ) => void) | undefined;
    const sendMessage = vi.fn(async (raw: unknown) => {
      if (raw !== null && typeof raw === "object" && "type" in raw) {
        const type = (raw as { readonly type?: unknown }).type;
        if (type === "vault/list" || type === "vault/sync") {
          return {
            ok: true as const,
            list: { site: null, forSite: [], all: [] },
          };
        }
      }
      return undefined;
    });
    vi.stubGlobal("chrome", {
      runtime: {
        getManifest: () => ({ version: "9.8.7" }),
        sendMessage,
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabs: {
        onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: {
          addListener: vi.fn((listener: typeof tabUpdated) => { tabUpdated = listener; }),
          removeListener: vi.fn(),
        },
      },
    });

    try {
      render(
        <App
          surface="side-panel"
          client={makeClient({ getStatus: vi.fn(async () => "unlocked" as const) })}
        />,
      );
      expect(await screen.findByText("No entries yet.")).toBeInTheDocument();
      const vaultCalls = (): unknown[] => sendMessage.mock.calls
        .map(([message]) => message)
        .filter((message) => message !== null
          && typeof message === "object"
          && "type" in message
          && ((message as { readonly type?: unknown }).type === "vault/list"
            || (message as { readonly type?: unknown }).type === "vault/sync"));
      expect(vaultCalls()).toHaveLength(2);

      const tab = (id: number, active: boolean): chrome.tabs.Tab => ({
        id,
        active,
        index: 0,
        pinned: false,
        highlighted: active,
        windowId: 1,
        incognito: false,
        selected: active,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
      });
      act(() => tabUpdated?.(2, { status: "complete" }, tab(2, false)));
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(vaultCalls()).toHaveLength(2);

      act(() => tabUpdated?.(1, { status: "complete" }, tab(1, true)));
      await waitFor(() => expect(vaultCalls()).toHaveLength(3));
      expect(vaultCalls()[2]).toEqual({ type: "vault/list" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
