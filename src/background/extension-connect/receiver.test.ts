import { openExtensionConnectOfferWithSeed } from "@palladin/crypto-testing";
import type { ExtensionConnectContext, ExtensionConnectExpected, ExtensionConnectOpened, ExtensionConnectRecipient } from "@palladin/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { masterKeyHandle } from "../../test/key-handles";
import type { PanelConnectUiEvent } from "../../shared/messaging/panel-connect";
import type { SessionStatus } from "../session/types";
import rawVectors from "./fixtures/extension-connect-v1.json";
import { ExtensionConnectReceiver, OFFER_TIMEOUT_MS } from "./receiver";
import { EXTENSION_CONNECT_PORT } from "./route";

interface CaseExpected extends ExtensionConnectExpected { connectNonce: string; recipientSeedHex: string }
const vectors = rawVectors as unknown as {
  positive: {
    synthetic: Record<string, string>;
    recipientPublicKey: string;
    expected: CaseExpected;
    messages: { hello: Record<string, string>; request: Record<string, string>; offer: Record<string, unknown>; ack: Record<string, string> };
    issue: { response: { context: ExtensionConnectContext } };
  };
  messageNegative: Array<{ type: string; name: string; message: unknown }>;
  openNegative: Array<{ name: string; expected: CaseExpected; offer: unknown }>;
};
const { positive } = vectors;
const ONBOARDING_URL = "chrome-extension://palladin/src/onboarding/index.html";
const hex = (value: string) => Uint8Array.from(value.match(/../g)!.map(byte => parseInt(byte, 16)));
const expectedOf = ({ apiOrigin, webOrigin, senderOrigin, extensionId, declinedAccountId }: CaseExpected): ExtensionConnectExpected =>
  ({ apiOrigin, webOrigin, senderOrigin, extensionId, declinedAccountId });

type Listener = (message: unknown) => void;

class FakePort {
  readonly posted: unknown[] = [];
  disconnected = false;
  private readonly messages: Listener[] = [];
  private readonly disconnects: (() => void)[] = [];
  readonly onMessage = { addListener: (listener: Listener) => { this.messages.push(listener); } };
  readonly onDisconnect = { addListener: (listener: () => void) => { this.disconnects.push(listener); } };

  constructor(readonly name: string, readonly sender: chrome.runtime.MessageSender) {}

  postMessage(message: unknown): void {
    if (this.disconnected) throw new Error("Attempting to use a disconnected port object");
    this.posted.push(message);
  }

  disconnect(): void { this.disconnected = true; }

  emit(message: unknown): void { for (const listener of this.messages) listener(message); }

  /** The other side closed the Port. */
  drop(): void {
    this.disconnected = true;
    for (const listener of this.disconnects) listener();
  }

  get port(): chrome.runtime.Port { return this as unknown as chrome.runtime.Port; }
}

let documents = 0;

function panelPort(origin: string, overrides: Partial<chrome.runtime.MessageSender> = {}) {
  documents += 1;
  return new FakePort(EXTENSION_CONNECT_PORT, {
    origin, url: `${origin}/vaults`, frameId: 0, documentId: `document-${documents}`, documentLifecycle: "active",
    tab: { id: documents, incognito: false } as chrome.tabs.Tab, ...overrides,
  });
}

interface HarnessOptions {
  expected?: CaseExpected;
  status?: SessionStatus;
  tutorialCompleted?: boolean;
  declinedAccountId?: string | null;
  complete?: (opened: ExtensionConnectOpened) => Promise<{ accountId: string; email: string }>;
  recipient?: () => ExtensionConnectRecipient;
}

function harness(options: HarnessOptions = {}) {
  const expected = options.expected ?? positive.expected;
  let status: SessionStatus = options.status ?? "signed-out";
  let userId: string | null = null;
  let tutorialCompleted = options.tutorialCompleted ?? true;
  let declined = options.declinedAccountId ?? expected.declinedAccountId;
  const frames = new Map<number, { documentId: string; url: string }>();
  const opens: ExtensionConnectExpected[] = [];
  const installers: Array<{ cancel: ReturnType<typeof vi.fn>; complete: ReturnType<typeof vi.fn> }> = [];
  const recipients: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
  const removeAccount = vi.fn(async () => { status = "signed-out"; userId = null; });
  const decline = vi.fn(async (accountId: string) => { declined = accountId; });

  const vectorRecipient = (): ExtensionConnectRecipient => {
    const dispose = vi.fn();
    recipients.push({ dispose });
    return {
      request: { type: "request", connectNonce: expected.connectNonce, recipientPublicKey: positive.recipientPublicKey },
      dispose,
      async open(offer, given) {
        opens.push(given);
        const opened = openExtensionConnectOfferWithSeed(hex(expected.recipientSeedHex), expected.connectNonce, offer, given);
        return { context: opened.context as ExtensionConnectContext, grantSecret: opened.grantSecret,
          accountSecret: opened.accountSecret, masterKey: masterKeyHandle(opened.masterKey) };
      },
    };
  };

  const receiver = new ExtensionConnectReceiver({
    browser: {
      extensionId: expected.extensionId,
      getTab: async tabId => ({ id: tabId, incognito: false }) as chrome.tabs.Tab,
      getFrame: async tabId => {
        const frame = frames.get(tabId);
        return frame ? { ...frame, documentLifecycle: "active", frameType: "outermost_frame", parentFrameId: -1,
          errorOccurred: false, frameId: 0 } as unknown as chrome.webNavigation.GetFrameResultDetails : null;
      },
    },
    session: {
      status: async () => status,
      userId: async () => userId,
      begin: async () => {
        const installer = {
          signal: new AbortController().signal,
          assertCurrent: vi.fn(),
          cancel: vi.fn(),
          complete: vi.fn(async (opened: ExtensionConnectOpened) => {
            const result = options.complete
              ? await options.complete(opened)
              : { accountId: opened.context.accountId, email: "user@example.test" };
            opened.masterKey.free();
            status = "unlocked";
            userId = result.accountId;
            return result;
          }),
        };
        installers.push(installer);
        return installer;
      },
      removeAccount,
    },
    markers: {
      tutorialCompleted: async () => tutorialCompleted,
      completeTutorial: async () => { tutorialCompleted = true; },
      declinedAccountId: async () => declined,
      decline,
      clearDeclined: async () => { declined = null; },
    },
    onboardingUrl: ONBOARDING_URL,
    initialize: async () => undefined,
    panel: () => ({ apiUrl: expected.apiOrigin, apiOrigin: expected.apiOrigin, webOrigin: expected.webOrigin }),
    createRecipient: async () => (options.recipient ?? vectorRecipient)(),
  });

  const connect = (port: FakePort, current = true) => {
    if (current) frames.set(port.sender.tab!.id!, { documentId: port.sender.documentId!, url: port.sender.url! });
    receiver.connectExternal(port.port);
    return port;
  };
  const ui = () => {
    const port = new FakePort("palladin.panel-connect.ui.v1", { id: expected.extensionId, url: ONBOARDING_URL, frameId: 0 });
    receiver.connectUi(port.port);
    return port;
  };
  const lastView = (port: FakePort) => (port.posted.filter(event => (event as PanelConnectUiEvent).type === "state").at(-1) as
    Extract<PanelConnectUiEvent, { type: "state" }> | undefined)?.view;

  return { receiver, connect, ui, lastView, frames, opens, installers, recipients, removeAccount, decline,
    setTutorialCompleted: (value: boolean) => { tutorialCompleted = value; } };
}

const hello = () => ({ ...positive.messages.hello });
const isRequest = (message: unknown) => (message as { type?: string }).type === "request";

afterEach(() => { vi.useRealTimers(); });

describe("extension connect receiver", () => {
  it("requests, opens the golden offer, installs and acknowledges", async () => {
    const h = harness();
    const ui = h.ui();
    const port = h.connect(panelPort(positive.expected.webOrigin));

    port.emit(hello());
    await vi.waitFor(() => expect(port.posted).toEqual([{ type: "request", connectNonce: positive.expected.connectNonce, recipientPublicKey: positive.recipientPublicKey }]));
    await vi.waitFor(() => expect(h.lastView(ui)).toEqual({ phase: "connecting" }));

    port.emit(positive.messages.offer);
    await vi.waitFor(() => expect(port.posted.at(-1)).toEqual(positive.messages.ack));

    expect(h.opens).toEqual([expectedOf(positive.expected)]);
    const opened = h.installers[0]!.complete.mock.calls[0]![0] as ExtensionConnectOpened;
    expect(opened.grantSecret).toBe(positive.synthetic.grantSecretBase64url);
    expect(opened.context).toEqual(positive.issue.response.context);
    expect(port.disconnected).toBe(true);
    await vi.waitFor(() => expect(h.lastView(ui)).toEqual({ phase: "connected", email: "user@example.test" }));
  });

  for (const { name, expected, offer } of vectors.openNegative) {
    it(`rejects the ${name} vector without installing`, async () => {
      const h = harness({ expected });
      const port = h.connect(panelPort(expected.senderOrigin));

      port.emit(hello());
      await vi.waitFor(() => expect(port.disconnected || port.posted.some(isRequest)).toBe(true));
      if (port.posted.some(isRequest)) {
        port.emit(offer);
        await vi.waitFor(() => expect(port.disconnected).toBe(true));
        for (const given of h.opens) expect(given).toEqual(expectedOf(expected));
      }
      expect(h.installers.flatMap(installer => installer.complete.mock.calls)).toEqual([]);
      expect(port.posted.some(message => (message as { type?: string }).type === "ack")).toBe(false);
      expect(h.recipients.every(recipient => recipient.dispose.mock.calls.length > 0)).toBe(true);
    });
  }

  for (const { name, message } of vectors.messageNegative.filter(item => item.type === "hello")) {
    it(`closes the Port on the ${name} hello without a request`, async () => {
      const h = harness();
      const port = h.connect(panelPort(positive.expected.webOrigin));
      port.emit(message);
      await vi.waitFor(() => expect(port.disconnected).toBe(true));
      expect(port.posted).toEqual([]);
    });
  }

  const senders: Array<[string, Partial<chrome.runtime.MessageSender>]> = [
    ["another extension", { id: "ponmlkjihgfedcbaponmlkjihgfedcba" }],
    ["a subframe", { frameId: 3 }],
    ["a prerendered document", { documentLifecycle: "prerender" }],
    ["an incognito tab", { tab: { id: 900, incognito: true } as chrome.tabs.Tab }],
    ["another origin", { origin: "https://attacker.example.test", url: "https://attacker.example.test/" }],
    ["a URL at another origin", { url: "https://attacker.example.test/" }],
  ];
  for (const [label, overrides] of senders) {
    it(`never requests from ${label}`, async () => {
      const h = harness();
      const port = h.connect(panelPort(positive.expected.webOrigin, overrides));
      port.emit(hello());
      await vi.waitFor(() => expect(port.disconnected).toBe(true));
      expect(port.posted.some(isRequest)).toBe(false);
    });
  }

  it("never requests once the top document was replaced", async () => {
    const h = harness();
    const port = h.connect(panelPort(positive.expected.webOrigin), false);
    h.frames.set(port.sender.tab!.id!, { documentId: "newer-document", url: port.sender.url! });
    port.emit(hello());
    await vi.waitFor(() => expect(port.disconnected).toBe(true));
    expect(port.posted).toEqual([]);
  });

  it("answers unavailable to a signed-in or locked extension", async () => {
    const h = harness({ status: "locked" });
    const port = h.connect(panelPort(positive.expected.webOrigin));
    port.emit(hello());
    await vi.waitFor(() => expect(port.posted).toEqual([{ type: "unavailable" }]));
    expect(port.disconnected).toBe(true);
    expect(h.installers).toEqual([]);
  });

  it("answers unavailable to another environment and to the declined account", async () => {
    const other = harness();
    const environment = other.connect(panelPort(positive.expected.webOrigin));
    environment.emit({ ...hello(), apiOrigin: "https://api.other.example.test" });
    await vi.waitFor(() => expect(environment.posted).toEqual([{ type: "unavailable" }]));

    const declined = harness({ declinedAccountId: positive.messages.hello.accountId! });
    const port = declined.connect(panelPort(positive.expected.webOrigin));
    port.emit(hello());
    await vi.waitFor(() => expect(port.posted).toEqual([{ type: "unavailable" }]));
  });

  it("keeps a Port silent until the tutorial completes", async () => {
    const h = harness({ tutorialCompleted: false });
    const ui = h.ui();
    const port = h.connect(panelPort(positive.expected.webOrigin));
    port.emit(hello());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(port.posted).toEqual([]);
    expect(port.disconnected).toBe(false);

    ui.emit({ type: "start" });
    await vi.waitFor(() => expect(port.posted.some(isRequest)).toBe(true));
  });

  it("keeps one request outstanding and tells the other Ports after success", async () => {
    const h = harness();
    const first = h.connect(panelPort(positive.expected.webOrigin));
    first.emit(hello());
    await vi.waitFor(() => expect(first.posted.some(isRequest)).toBe(true));
    const second = h.connect(panelPort(positive.expected.webOrigin));
    second.emit(hello());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(second.posted).toEqual([]);

    first.emit(positive.messages.offer);
    await vi.waitFor(() => expect(second.posted).toEqual([{ type: "unavailable" }]));
    expect(h.installers).toHaveLength(1);
  });

  it("waits for Try again after a failure and then connects through the next Port", async () => {
    let fail = true;
    const h = harness({ complete: async opened => {
      if (fail) throw new Error("redeem failed");
      return { accountId: opened.context.accountId, email: "user@example.test" };
    } });
    const ui = h.ui();
    const first = h.connect(panelPort(positive.expected.webOrigin));
    first.emit(hello());
    await vi.waitFor(() => expect(first.posted.some(isRequest)).toBe(true));
    first.emit(positive.messages.offer);
    await vi.waitFor(() => expect(h.lastView(ui)).toEqual({ phase: "failed" }));
    expect(first.disconnected).toBe(true);
    expect(first.posted.some(message => (message as { type?: string }).type === "unavailable")).toBe(false);

    const reconnected = h.connect(panelPort(positive.expected.webOrigin));
    reconnected.emit(hello());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reconnected.posted).toEqual([]);

    fail = false;
    ui.emit({ type: "retry" });
    await vi.waitFor(() => expect(reconnected.posted.some(isRequest)).toBe(true));
    reconnected.emit(positive.messages.offer);
    await vi.waitFor(() => expect(h.lastView(ui)).toEqual({ phase: "connected", email: "user@example.test" }));
  });

  it("cancels the attempt when the panel goes away", async () => {
    const h = harness();
    const port = h.connect(panelPort(positive.expected.webOrigin));
    port.emit(hello());
    await vi.waitFor(() => expect(port.posted.some(isRequest)).toBe(true));
    port.drop();
    await vi.waitFor(() => expect(h.installers[0]!.cancel).toHaveBeenCalled());
    expect(h.recipients[0]!.dispose).toHaveBeenCalled();
  });

  it("wipes the one-time key when no offer arrives in time", async () => {
    vi.useFakeTimers();
    const h = harness();
    const port = h.connect(panelPort(positive.expected.webOrigin));
    port.emit(hello());
    await vi.waitFor(() => expect(port.posted.some(isRequest)).toBe(true));
    await vi.advanceTimersByTimeAsync(OFFER_TIMEOUT_MS);
    expect(h.recipients[0]!.dispose).toHaveBeenCalled();
    expect(h.installers[0]!.cancel).toHaveBeenCalled();
    expect(port.posted.at(-1)).toEqual({ type: "unavailable" });
  });

  it("disconnects with Not my account and remembers only that account", async () => {
    const h = harness();
    const ui = h.ui();
    const port = h.connect(panelPort(positive.expected.webOrigin));
    port.emit(hello());
    await vi.waitFor(() => expect(port.posted.some(isRequest)).toBe(true));
    port.emit(positive.messages.offer);
    await vi.waitFor(() => expect(h.lastView(ui)).toEqual({ phase: "connected", email: "user@example.test" }));

    ui.emit({ type: "disconnect" });
    await vi.waitFor(() => expect(ui.posted).toContainEqual({ type: "disconnected", ok: true }));
    expect(h.decline).toHaveBeenCalledWith(positive.issue.response.context.accountId);
    expect(h.removeAccount).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(h.lastView(ui)?.phase).not.toBe("connected"));

    const again = h.connect(panelPort(positive.expected.webOrigin));
    again.emit(hello());
    await vi.waitFor(() => expect(again.posted).toEqual([{ type: "unavailable" }]));
  });

  it("refuses the UI channel to any page but onboarding", () => {
    const h = harness();
    const page = new FakePort("palladin.panel-connect.ui.v1", { id: positive.expected.extensionId, url: "chrome-extension://palladin/src/popup/index.html", frameId: 0 });
    h.receiver.connectUi(page.port);
    expect(page.disconnected).toBe(true);
    const web = new FakePort("palladin.panel-connect.ui.v1", { url: ONBOARDING_URL, frameId: 0 });
    h.receiver.connectUi(web.port);
    expect(web.disconnected).toBe(true);
  });
});
