import type { WorkspaceCommand, WorkspaceReply } from '../../shared/workspace/commands';
import { hasVaultManagePermission } from '../capture/permissions';
import type { McpVaults } from '../mcp/vault';
import { isManualEntrySaveInput } from '../vault/commands';
import { applyEntryEdit, entryEditInput } from '../vault/entry-edit';
import { WorkspaceError, type WorkspaceOperation } from './service';

export interface EntryEditDeps {
  vaults: McpVaults;
  data: { refreshAfterWrite(): Promise<unknown> };
  accessToken(): Promise<string | null>;
  changed(): void;
}

/** Opens one Entry for the edit form and saves it back. An edit applies to the revision the member saw and to nothing newer. */
export async function handleEntryEdit({ vaults, data, accessToken, changed }: EntryEditDeps, command: WorkspaceCommand, operation: WorkspaceOperation): Promise<WorkspaceReply | null> {
  if (command.type !== 'workspace/entry-edit-load' && command.type !== 'workspace/entry-edit-save') return null;
  // The values leave the worker only for a member who may save them; the backend decides about the save.
  if (!hasVaultManagePermission(await accessToken())) throw new WorkspaceError('forbidden');
  const { vaultId, entryId } = command;
  if (command.type === 'workspace/entry-edit-load') {
    const { detail, secret } = await vaults.open(vaultId, operation, vault => vault.read(entryId));
    const entry = entryEditInput(secret);
    if (entry === null) throw new WorkspaceError('edit-in-panel');
    return { ok: true, data: { revision: detail.currentRevision, entry } };
  }
  const { entry, revision } = command;
  if (!isManualEntrySaveInput(entry)) throw new WorkspaceError('invalid');
  await vaults.open(vaultId, operation, async vault => {
    const { detail, secret: previous } = await vault.read(entryId);
    if (detail.currentRevision !== revision) throw new WorkspaceError('conflict');
    const edit = applyEntryEdit(previous, entry);
    if (edit === null) throw new WorkspaceError('invalid');
    const host = (secret: typeof previous) => secret.entryType === 'credential' ? secret.content.urlDomain : null;
    const { icon } = await vault.chooseIcon(edit.icon, host(edit.next), { icon: previous.icon, host: host(previous) });
    const body = await vault.sealEntryUpdate(detail, previous, { ...edit.next, icon });
    vault.assertCurrent();
    await operation.request(`/api/vaults/${vaultId}/entries/${entryId}`, 'PUT', body);
    await vault.noteSaved({ detail });
  });
  await data.refreshAfterWrite().catch(() => undefined);
  changed();
  return { ok: true, data: null };
}
