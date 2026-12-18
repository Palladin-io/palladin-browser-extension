import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import type { WorkspaceOperation } from '../workspace/service';
import type { McpAddFlow } from './add-flow';
import type { McpVaults } from './vault';

/** Every command answers at once with the view; the work itself goes on without the popup. */
export async function handleMcpAdd(flow: McpAddFlow, vaults: McpVaults, command: WorkspaceCommand, operation: WorkspaceOperation): Promise<WorkspaceReply | null> {
  switch (command.type) {
    case 'workspace/mcp-add-state': break;
    case 'workspace/mcp-add-start': await flow.start(command.source); break;
    case 'workspace/mcp-add-step':
      switch (command.action) {
        case 'accept-offer': flow.acceptOffer(command.flowId); break;
        case 'sign-in': flow.signIn(command.flowId); break;
        case 'cancel-sign-in': flow.cancelSignIn(command.flowId); break;
        case 'use-key': flow.useApiKey(command.flowId); break;
        case 'tools': flow.showTools(command.flowId); break;
        case 'discard': flow.discard(command.flowId); break;
      }
      break;
    case 'workspace/mcp-add-test':
      flow.testKey(command.flowId, { headerName: command.headerName, value: command.value, existingEntryId: command.keyEntryId });
      break;
    case 'workspace/mcp-add-save': {
      const { flowId, name, keyLabel, icon, color } = command;
      flow.save(flowId, { name, keyLabel, icon, color });
      break;
    }
    case 'workspace/mcp-host-icon': {
      const icon = await vaults.websiteIcon(command.host, operation);
      return { ok: true, data: { icon: icon && `public-asset:${icon.assetId}` } };
    }
    default: return null;
  }
  return { ok: true, data: flow.view() };
}
