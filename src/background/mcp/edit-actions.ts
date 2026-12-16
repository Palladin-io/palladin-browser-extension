import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import { isMcpHeaderName } from '../../shared/workspace/mcp-source';
import { hidesMcpQuery, shownMcpUrl } from '../../shared/workspace/mcp-url';
import type { McpMemberSecret } from '../vault/protocol2/service';
import { WorkspaceError, type WorkspaceOperation } from '../workspace/service';
import type { McpAddFlow } from './add-flow';
import { publicHttpsUrl } from './http';
import { updateMcpServer, type McpServerChange } from './server-update';
import type { McpVaults } from './vault';

export interface McpEditDeps {
  vaults: McpVaults;
  flow: McpAddFlow;
  data: { refreshAfterWrite(): Promise<unknown> };
  changed(): void;
}

type Edit = Extract<WorkspaceCommand, { type: 'workspace/mcp-edit' }>;

export async function handleMcpEdit({ vaults, flow, data, changed }: McpEditDeps, command: WorkspaceCommand, operation: WorkspaceOperation): Promise<WorkspaceReply | null> {
  if (command.type === 'workspace/mcp-edit') {
    await vaults.open(command.vaultId, operation, async vault => {
      const current = await vault.readShownServer(command.entryId, command.revision);
      await updateMcpServer(vault, operation, current, inPlaceChange(current.secret, command));
    });
    await data.refreshAfterWrite().catch(() => undefined);
    changed();
    return { ok: true, data: null };
  }
  if (command.type === 'workspace/mcp-edit-connect') {
    const { vaultId, entryId, revision, name, description, icon, color } = command;
    const { content } = await vaults.open(vaultId, operation, async vault => (await vault.readShownServer(entryId, revision)).secret);
    await flow.startEdit({ vaultId, entryId, revision, name, description, icon, color }, {
      url: editedUrl(command.url, content.server.url), headers: content.extraHeaders, method: command.authKind,
    });
    return { ok: true, data: flow.view() };
  }
  return null;
}

function inPlaceChange({ content }: McpMemberSecret, { name, description, icon, color, header }: Edit): McpServerChange {
  const presentation = { name, description, icon, color };
  if (!header) return { ...presentation, resetConnection: false };
  const { auth, server, extraHeaders } = content;
  // Anything that concerns a sign-in goes through the connect step: the stored tokens must not meet a new address.
  if (auth.kind !== 'header' || !isMcpHeaderName(header.name)) throw new WorkspaceError('invalid');
  const nextUrl = editedUrl(header.url, server.url);
  const url = publicHttpsUrl(nextUrl);
  if (!url || hidesMcpQuery(nextUrl)) throw new WorkspaceError('invalid');
  // The key was given for the old host. The popup asks; this makes sure that nothing saves without the answer.
  if (url.origin !== new URL(server.url).origin && header.keyEntryId === auth.keyEntryId && header.confirmedHost !== url.host) throw new WorkspaceError('invalid');
  const changed = nextUrl !== server.url || header.keyEntryId !== auth.keyEntryId || header.name !== auth.headerName;
  return {
    ...presentation, resetConnection: changed,
    config: { url: nextUrl, host: url.hostname, auth: { ...auth, headerName: header.name, keyEntryId: header.keyEntryId, prefix: prefixFor(auth, header.name) },
      extraHeaders: extraHeaders.filter(item => item.name.toLowerCase() !== header.name.toLowerCase()) },
  };
}

/** A scheme belongs to `Authorization`; another header carries the bare key. */
const prefixFor = (auth: { headerName: string; prefix: string }, name: string): string =>
  name.toLowerCase() === auth.headerName.toLowerCase() ? auth.prefix : name.toLowerCase() === 'authorization' ? 'Bearer ' : '';

/** The popup never sees the query, so an address it returns unchanged is the stored one. */
const editedUrl = (shown: string, stored: string): string => shown.trim() === shownMcpUrl(stored) ? stored : shown.trim();
