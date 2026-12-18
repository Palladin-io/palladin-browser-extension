import { PASSKEY_CHANNEL, type PasskeySettled } from '@shared/messaging/passkey';
import { currentCaptureDocument } from '../capture/document-route-runtime';
import { hasVaultManagePermission } from '../capture/permissions';
import { serverConfig } from '../config/server-runtime';
import { sessionManager } from '../session/runtime';
import { loadInlineIcon } from '../vault/inline-icon';
import { credentialWriter, vaultData } from '../vault/runtime';
import { PasskeyRequests } from './requests';


export const passkeyRequests = new PasskeyRequests({
  now: () => Date.now(),
  status: () => sessionManager.getStatus(),
  metadata: () => vaultData.getMetadata(),
  reveal: (vaultId, entryId) => vaultData.revealCurrentEntry(vaultId, entryId),
  vaults: async () => hasVaultManagePermission(await sessionManager.getAccessToken()) ? vaultData.sharedCopyVaults() : [],
  save: async (secret, vaultId, assertCurrent, icon) => {
    const result = await vaultData.saveCurrentEntry(secret, vaultId, assertCurrent, icon);
    return result.status === 'saved' && result.entryId && result.vaultId ? { vaultId: result.vaultId, entryId: result.entryId } : null;
  },
  current: ({ browserDocumentId, ...source }) => source.frameId === 0 && browserDocumentId
    ? currentCaptureDocument({ ...source, browserDocumentId, topDocumentId: browserDocumentId }) : Promise.resolve(false),
  settle: async (source, requestId, result) => {
    if (!source.browserDocumentId) return;
    const message: PasskeySettled = { channel: PASSKEY_CHANNEL, type: 'settled', requestId, result };
    await chrome.tabs.sendMessage(source.tabId, message, { documentId: source.browserDocumentId });
  },
  loadIcon: icon => loadInlineIcon(serverConfig.apiUrl, icon),
  icon: rpId => credentialWriter.captureIcon(`https://${rpId}`),
});
