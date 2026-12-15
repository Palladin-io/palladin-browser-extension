import { createExtensionConnectRecipient } from "@palladin/crypto";

import { webAppUrl } from "@shared/config/web-app";
import { initCryptoCore } from "@shared/crypto/core";
import { env } from "../config/env";
import { initializeServerConfig, serverConfig } from "../config/server-runtime";
import { ONBOARDING_PAGE_PATH } from "../onboarding";
import { sessionManager } from "../session/runtime";
import { ExtensionConnectMarkerStore } from "./markers";
import { panelAuthority } from "./panel-authority";
import { ExtensionConnectReceiver } from "./receiver";

export const extensionConnect = new ExtensionConnectReceiver({
  browser: {
    extensionId: chrome.runtime.id,
    getTab: tabId => chrome.tabs.get(tabId),
    getFrame: tabId => chrome.webNavigation.getFrame({ tabId, frameId: 0 }),
  },
  session: {
    status: () => sessionManager.getStatus(),
    userId: () => sessionManager.getUserId(),
    begin: (apiUrl, assertRouteCurrent) => sessionManager.beginExtensionConnect(apiUrl, assertRouteCurrent),
    removeAccount: () => sessionManager.removeAccountFromBrowser(),
  },
  markers: new ExtensionConnectMarkerStore({
    get: keys => chrome.storage.local.get(keys),
    set: items => chrome.storage.local.set(items),
    remove: keys => chrome.storage.local.remove(keys),
  }),
  onboardingUrl: chrome.runtime.getURL(ONBOARDING_PAGE_PATH),
  initialize: () => Promise.all([initCryptoCore(), initializeServerConfig()]),
  panel: () => panelAuthority(serverConfig.activeConnection, serverConfig.apiUrl, env.apiUrl, webAppUrl),
  createRecipient: createExtensionConnectRecipient,
});
