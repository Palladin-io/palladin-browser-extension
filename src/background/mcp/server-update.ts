import type { McpMemberSecret } from '../vault/protocol2/service';
import type { WorkspaceOperation } from '../workspace/service';
import { mcpServerPath, newKeySecret, type McpEntry, type McpIconChoice, type McpServerConfig, type McpVault } from './vault';

export interface McpServerChange {
  name?: string;
  description?: string;
  icon?: McpIconChoice;
  color?: string | null | undefined;
  config?: Pick<McpServerConfig, 'url' | 'host' | 'auth' | 'extraHeaders'>;
  /** Saved in the same request; `config.auth` names it. */
  newKey?: { entryId: string; label: string; value: string };
  /** The address or the sign-in changes: the stored tokens are deleted and never reach the new address. */
  resetConnection: boolean;
}

/** Saves the next revision of a server together with a new package for every Agent that has access. The keys stay. */
export async function updateMcpServer(
  vault: McpVault, operation: WorkspaceOperation, current: McpEntry, change: McpServerChange, sending?: (secret: McpMemberSecret) => void,
): Promise<McpMemberSecret> {
  const { secret: previous, detail } = current;
  const { config, newKey } = change;
  const name = change.name?.trim().normalize('NFC') ?? previous.memberLabel;
  const { icon } = await vault.chooseIcon(change.icon, config?.host ?? previous.content.server.host, { icon: previous.icon, host: previous.content.server.host });
  const secret: McpMemberSecret = {
    ...previous, memberLabel: name, icon, color: change.color === undefined ? previous.color : change.color,
    agentLabel: previous.agentLabel === previous.memberLabel ? name : previous.agentLabel,
    description: change.description === undefined ? previous.description : change.description.trim().normalize('NFC') || null,
    content: { ...previous.content, ...(config ? { server: { url: config.url, host: config.host }, auth: config.auth, extraHeaders: config.extraHeaders } : {}) },
  };
  const key = newKey && { entryId: newKey.entryId, secret: newKeySecret(newKey.label, newKey.value) };
  const { auth } = secret.content;
  const body = {
    update: await vault.sealUpdate(current, secret, key), resetConnection: change.resetConnection,
    ...(key ? { keyEntry: await vault.sealNew(key.entryId, key.secret) } : auth.kind === 'header' ? { keyEntryId: auth.keyEntryId } : {}),
  };
  vault.assertCurrent();
  sending?.(secret);
  await operation.request(mcpServerPath(detail.vaultId, detail.id), 'PUT', body);
  await vault.noteSaved(current);
  return secret;
}
