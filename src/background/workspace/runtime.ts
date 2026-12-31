import { credentialWriter, keyEpochFloor, vaultData } from '../vault/runtime';
import { webAppUrl } from '../../shared/config/web-app';
import { Protocol2VaultClient } from '../vault/protocol2/client';
import { handleEntryEdit } from './entry-edit-actions';
import { EntryActions } from './entry-actions';
import { McpActions } from './mcp-actions';
import { handleMcpAdd } from '../mcp/add-actions';
import { McpAddFlow } from '../mcp/add-flow';
import { handleMcpEdit } from '../mcp/edit-actions';
import { refusedRecovery } from '../mcp/recovery-runtime';
import { McpConnections } from '../mcp/connections';
import { McpUpkeep } from '../mcp/upkeep';
import { McpHandover } from '../mcp/handover';
import { browserMcpPlatform } from '../mcp/platform';
import { McpVaults } from '../mcp/vault';
import { SubmissionActions } from './submission-actions';
import { serverConfig } from '../config/server-runtime';
import { sessionManager } from '../session/runtime';
import { WorkspaceError, WorkspaceService } from './service';
import { env } from '../config/env';
import { vaultChanged } from '../../shared/messaging/surface-state';

const vaultClient = new Protocol2VaultClient(
  (...args) => fetch(...args),
  () => serverConfig.networkApiUrl,
);
const session = {
  getMemberKey: () => sessionManager.getKeys(),
  getUserId: () => sessionManager.getUserId(),
  getAccessToken: () => sessionManager.getAccessToken(),
  refreshAccessToken: () => sessionManager.refreshAccessToken(),
};
/** The panel of the saved connection, or the one this build was configured with for its own API. */
export function activePanelUrl(): string | null {
  return serverConfig.activeConnection?.webUrl ?? (serverConfig.apiUrl === env.apiUrl ? webAppUrl : null);
}
const entryActions = new EntryActions({
  data: vaultData,
  setSignIn: (vaultId, entryId, binding, label, stillAuthorized, fieldId, agentVisible) =>
    credentialWriter.setEntrySignIn(vaultId, entryId, binding, label, stillAuthorized, fieldId, agentVisible),
  keyEpochFloor,
  client: vaultClient,
  session,
  webUrl: () => {
    const url = activePanelUrl();
    if (url === null) throw new WorkspaceError('invalid');
    return url;
  },
});
const submissionActions = new SubmissionActions({
  client: vaultClient,
  session,
  keyEpochFloor,
  writer: credentialWriter,
  data: vaultData,
  randomUUID: () => crypto.randomUUID(),
});

const mcpPlatform = browserMcpPlatform('Palladin');
const mcpVaults = new McpVaults({ client: vaultClient, session, keyEpochFloor, writer: credentialWriter, data: vaultData });
const mcpAdd: McpAddFlow = new McpAddFlow({
  platform: mcpPlatform, vaults: mcpVaults, data: vaultData, run: work => workspaceService.run(work),
  saved: () => publishVaultChanged(), connections: {
    connect: (...args) => mcpConnections.connect(...args), takeSession: (...args) => mcpConnections.takeSession(...args), endSession: (...args) => mcpConnections.endSession(...args),
  }, randomUUID: () => crypto.randomUUID(),
});

const mcpConnections = new McpConnections({
  platform: mcpPlatform, vaults: mcpVaults, data: vaultData, accessToken: session.getAccessToken, run: work => workspaceService.run(work), changed: () => publishVaultChanged(),
  recovery: refusedRecovery(() => serverConfig.apiUrl),
});
const mcpUpkeep = new McpUpkeep({
  platform: mcpPlatform, vaults: mcpVaults, connections: mcpConnections, data: vaultData, accessToken: session.getAccessToken, changed: () => publishVaultChanged(), random: Math.random,
});
const mcpActions = new McpActions({ data: vaultData, session, connections: mcpConnections, randomUUID: () => crypto.randomUUID() });

export const mcpHandover = new McpHandover({
  flow: mcpAdd, unlocked: () => sessionManager.getKeys() !== null, accessToken: session.getAccessToken,
  hasSignInWindow: () => mcpPlatform.identity() !== null, now: () => Date.now(),
});

export const workspaceService: WorkspaceService = new WorkspaceService({
  session: sessionManager,
  actions: {
    handle: async (command, operation) => command.type === 'workspace/mcp-handover'
      ? { ok: true, data: { open: mcpHandover.take(), offered: mcpAdd.view()?.step === 'offered' } } :
      (await submissionActions.handle(command, operation)) ?? (await mcpActions.handle(command, operation))
        ?? (await handleMcpAdd(mcpAdd, mcpVaults, command, operation))
        ?? (await handleMcpEdit({ vaults: mcpVaults, flow: mcpAdd, data: vaultData, accessToken: session.getAccessToken, changed: publishVaultChanged }, command, operation))
        ?? (await handleEntryEdit({ vaults: mcpVaults, data: vaultData, accessToken: session.getAccessToken, changed: publishVaultChanged }, command, operation))
        ?? entryActions.handle(command, operation),
    attachAuditReasons: (page, operation) => entryActions.attachAuditReasons(page, operation),
    clear: () => {
      entryActions.clear();
      submissionActions.clear();
      mcpActions.clear();
      mcpAdd.discard();
      mcpConnections.clear();
      mcpHandover.clear();
    },
  },
  apiUrl: () => serverConfig.networkApiUrl,
  fetch: (...args) => fetch(...args),
});
/** The same notice as after any other Vault change of the worker. */
function publishVaultChanged(): void {
  void chrome.runtime.sendMessage(vaultChanged()).catch(() => undefined);
}
sessionManager.hooks.onLocked(() => workspaceService.lock());
sessionManager.hooks.onUnlocked(() => void workspaceService.run(operation => mcpUpkeep.run(operation)).catch(() => undefined));
