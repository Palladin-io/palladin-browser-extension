import { credentialWriter, keyEpochFloor, vaultData } from '../vault/runtime';
import { webAppUrl } from '../../shared/config/web-app';
import { Protocol2VaultClient } from '../vault/protocol2/client';
import { EntryActions } from './entry-actions';
import { McpActions } from './mcp-actions';
import { SubmissionActions } from './submission-actions';
import { serverConfig } from '../config/server-runtime';
import { sessionManager } from '../session/runtime';
import { WorkspaceError, WorkspaceService } from './service';
import { env } from '../config/env';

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
const entryActions = new EntryActions({
  data: vaultData,
  setSignIn: (vaultId, entryId, binding, label, stillAuthorized, fieldId, agentVisible) =>
    credentialWriter.setEntrySignIn(vaultId, entryId, binding, label, stillAuthorized, fieldId, agentVisible),
  keyEpochFloor,
  client: vaultClient,
  session,
  webUrl: () => {
    const connection = serverConfig.activeConnection;
    if (connection) return connection.webUrl;
    if (serverConfig.apiUrl !== env.apiUrl) throw new WorkspaceError('invalid');
    return webAppUrl;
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
const mcpActions = new McpActions({ data: vaultData, session, randomUUID: () => crypto.randomUUID() });

export const workspaceService = new WorkspaceService({
  session: sessionManager,
  actions: {
    handle: async (command, operation) =>
      (await submissionActions.handle(command, operation)) ?? (await mcpActions.handle(command, operation))
        ?? entryActions.handle(command, operation),
    attachAuditReasons: (page, operation) => entryActions.attachAuditReasons(page, operation),
    clear: () => {
      entryActions.clear();
      submissionActions.clear();
      mcpActions.clear();
    },
  },
  apiUrl: () => serverConfig.networkApiUrl,
  fetch: (...args) => fetch(...args),
});
sessionManager.hooks.onLocked(() => workspaceService.lock());
