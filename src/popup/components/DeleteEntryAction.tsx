import { useRef, useState } from 'react';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { VaultClient } from '../vault/client';
import { useI18n } from '../i18n';
import { Button } from './Button';
import { PopupIcon } from './PopupIcon';

/** Last row of an Entry's `detail-navigation`: moves the Entry to Recently Deleted after a confirmation. */
export function DeleteEntryAction({ entry, client, onDeleted }: {
  entry: EntryMetadata;
  client: VaultClient;
  onDeleted(): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  const deleteInFlight = useRef(false);
  async function deleteEntry() {
    if (deleteInFlight.current) return;
    deleteInFlight.current = true;
    setDeleting(true);
    setDeleteError(false);
    try {
      await client.deleteEntry(entry.vaultId, entry.id);
      onDeleted();
    } catch {
      setDeleteError(true);
    } finally {
      deleteInFlight.current = false;
      setDeleting(false);
    }
  }
  return <>
      <button className="detail-link detail-link--danger" onClick={() => setConfirmDelete(true)} disabled={deleting}>
        <PopupIcon name="delete" />
        {t('vault.deleteEntry')}
        <PopupIcon name="chevron" />
      </button>
      {confirmDelete ? (
        <div className="detail-delete-confirm">
          <p className="entry-status">{t('vault.deleteConfirm', { name: entry.name })}</p>
          <div className="workspace-actions">
            <Button variant="subtle" disabled={deleting} onClick={() => { setConfirmDelete(false); setDeleteError(false); }}>
              {t('vault.deleteCancel')}
            </Button>
            <Button variant="danger" loading={deleting} onClick={() => void deleteEntry()}>
              {t(deleting ? 'vault.deleting' : 'vault.deleteConfirmAction')}
            </Button>
          </div>
          {deleteError ? <p className="entry-status vault-error" role="alert">{t('vault.deleteError')}</p> : null}
        </div>
      ) : null}
  </>;
}
