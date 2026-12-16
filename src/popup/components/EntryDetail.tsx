import { TotpCaptureSurface } from '../capture/TotpCapturePrompt';
import { AuditPanel } from '../workspace/AuditPanel';
import { SharingPanel } from '../workspace/SharingPanel';
import { EntryFields } from '../workspace/EntryFields';
import type { WorkspaceClient } from '../workspace/client';
import { useRef, useState } from 'react';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { VaultClient } from '../vault/client';
import { useI18n } from '../i18n';
import { configuredPanelUrl } from '@shared/config/web-app';
import { fillMessage } from '../vault/messages';
import { EntryIcon } from './EntryIcon';
import { Button } from './Button';
import { ENTRY_PASSKEY, ENTRY_UNSUPPORTED } from '../vault/entry-type';
import { PopupIcon } from './PopupIcon';

export function EntryDetail({
  entry,
  client,
  onBack,
  workspaceClient,
  onGrants,
  onLogs,
  onShares,
  revision = 0,
}: {
  entry: EntryMetadata;
  revision?: number;
  workspaceClient: WorkspaceClient;
  onGrants(): void;
  onLogs(): void;
  onShares?(): void;
  client: VaultClient;
  onBack(): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [deleteError, setDeleteError] = useState(false);
  const deleteInFlight = useRef(false);
  async function deleteEntry() {
    if (deleteInFlight.current) return;
    deleteInFlight.current = true;
    setDeleting(true);
    setDeleteError(false);
    try {
      await client.deleteEntry(entry.vaultId, entry.id);
      setDeleted(true);
    } catch {
      setDeleteError(true);
    } finally {
      deleteInFlight.current = false;
      setDeleting(false);
    }
  }
  const [sharing, setSharing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  async function fill() {
    setBusy(true);
    try {
      setMessage(
        fillMessage(
          await (entry.type === 3
            ? client.fill(entry.vaultId, entry.id)
            : client.login(entry.vaultId, entry.id)),
          t,
        ),
      );
    } catch {
      setMessage(t('fill.error'));
    } finally {
      setBusy(false);
    }
  }
  if (deleted) return <p className="entry-status" role="status">{t('vault.deleted')}</p>;
  const supported = entry.type !== ENTRY_UNSUPPORTED;
  const releasable = supported && entry.type !== ENTRY_PASSKEY;
  const identity = <>
        {sharing ? <button className="toolbar-icon" aria-label={t('common.back')} title={t('common.back')} onClick={() => setSharing(false)}><PopupIcon name="back" /></button> : null}
        <EntryIcon
          name={entry.name}
          type={entry.type}
          {...(entry.icon ? { icon: entry.icon } : {})}
          {...(entry.color ? { color: entry.color } : {})}
        />
        <div className="detail-identity">
          <h2 title={entry.name}>{entry.name}</h2>
          <p>{entry.vaultName}</p>
        </div>
  </>;
  return (
    <section className="entry-detail" aria-label={t('detail.title')}>
      <button className="link-btn detail-back" onClick={onBack}>
        <PopupIcon name="back" />
        {t('common.back')}
      </button>
      {!sharing ? <div className="detail-heading entry-identity-card">
        {identity}
        {(entry.type === 1 && entry.urlDomain) || entry.type === 3 ? (
          <Button variant="contrast" loading={busy} onClick={() => void fill()}>
            {t(entry.type === 3 ? 'common.fill' : 'vault.logIn')}
          </Button>
        ) : null}
        {releasable ? <button className="toolbar-icon" aria-label={t('share.action')} title={t('share.action')} onClick={() => setSharing(true)}><PopupIcon name="share" /></button> : null}
      </div> : null}
      {sharing ? <SharingPanel client={workspaceClient} vaultClient={client} entries={[entry]} initialEntry={entry} initialCreate embedded heading={identity} onClose={() => setSharing(false)} /> : null}
      <div hidden={sharing}>
      {supported ? <EntryFields
        client={workspaceClient}
        vaultClient={client}
        vaultId={entry.vaultId}
        entryId={entry.id}
      /> : <div className="detail-fields"><p className="detail-unsupported">{t('entry.unsupportedUpdate')}</p></div>}
      <div className="detail-navigation">
      {supported ? <>
      {entry.type === 1 ? <TotpCaptureSurface revision={revision} entry={entry} /> : null}
      {releasable ? <>
      <button className="detail-link" onClick={onGrants}>
        <PopupIcon name="agent" />
        {t('workspace.grants')}
        <PopupIcon name="chevron" />
      </button>
      <button className="detail-link" onClick={() => setSharing(true)}>
        <PopupIcon name="share" />
        {t('share.action')}
        <PopupIcon name="chevron" />
      </button>
      {onShares ? <button className="detail-link" onClick={onShares}>
        <PopupIcon name="share-history" />
        {t('share.history')}
        <PopupIcon name="chevron" />
      </button> : null}
      </> : null}
      <button className="detail-link" onClick={onLogs}>
        <PopupIcon name="logs" />
        {t('workspace.logs')}
        <PopupIcon name="chevron" />
      </button>
      <button
        className="detail-link"
        onClick={() =>
          void configuredPanelUrl(`/vaults/${encodeURIComponent(entry.vaultId)}/entries/${encodeURIComponent(entry.id)}`)
            .then(url => chrome.tabs.create({ url })).catch(() => {})
        }
      >
        <PopupIcon name="external" />
        {t('vault.openWebPanel')}
        <PopupIcon name="chevron" />
      </button>
      </> : null}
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
      </div>
      {supported && !sharing ? <AuditPanel client={workspaceClient} entries={[entry]} vaultId={entry.vaultId} entryId={entry.id} preview onViewAll={onLogs} /> : null}
      </div>
      {message ? (
        <p role="status" className="entry-status">
          {message}
        </p>
      ) : null}
    </section>
  );
}
