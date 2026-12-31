import { TotpCaptureSurface } from '../capture/TotpCapturePrompt';
import { AuditPanel } from '../workspace/AuditPanel';
import { SharingPanel } from '../workspace/SharingPanel';
import { EntryFields } from '../workspace/EntryFields';
import type { WorkspaceClient } from '../workspace/client';
import { useState } from 'react';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { VaultClient } from '../vault/client';
import { useI18n } from '../i18n';
import { configuredPanelUrl } from '@shared/config/web-app';
import { fillMessage } from '../vault/messages';
import { EntryEditError } from '../entries/EntryEditError';
import { EntryIcon } from './EntryIcon';
import { Button } from './Button';
import { DeleteEntryAction } from './DeleteEntryAction';
import { ENTRY_BANK_ACCOUNT, isGenericEntryType, isGrantableEntryType, isReleasableEntryType } from '../vault/entry-type';
import { PopupIcon } from './PopupIcon';

export function EntryDetail({
  entry,
  client,
  onBack,
  workspaceClient,
  onGrants,
  onLogs,
  onShares,
  onEdit,
  revision = 0,
}: {
  entry: EntryMetadata;
  revision?: number;
  workspaceClient: WorkspaceClient;
  onGrants(): void;
  onLogs(): void;
  onShares?(): void;
  /** Opens the edit form; it rejects when the Entry cannot be edited here. */
  onEdit(): Promise<void>;
  client: VaultClient;
  onBack(): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [deleted, setDeleted] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState(false);
  const [editError, setEditError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  async function fill() {
    setBusy(true);
    try {
      setMessage(
        fillMessage(
          await (entry.type === 3 || entry.type === ENTRY_BANK_ACCOUNT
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
  async function edit() {
    setOpening(true);
    setEditError(null);
    try { await onEdit(); } catch (error) { setEditError(error); setOpening(false); }
  }
  if (deleted) return <p className="entry-status" role="status">{t('vault.deleted')}</p>;
  const supported = isGenericEntryType(entry.type);
  const releasable = isReleasableEntryType(entry.type);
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
        {(entry.type === 1 && entry.urlDomain) || entry.type === 3 || entry.type === ENTRY_BANK_ACCOUNT ? (
          <Button variant="contrast" loading={busy} onClick={() => void fill()}>
            {t(entry.type === 3 || entry.type === ENTRY_BANK_ACCOUNT ? 'common.fill' : 'vault.logIn')}
          </Button>
        ) : null}
        {releasable ? <button className="toolbar-icon" aria-label={t('entry.edit')} title={t('entry.edit')} disabled={opening} onClick={() => void edit()}><PopupIcon name="edit" /></button> : null}
        {releasable ? <button className="toolbar-icon" aria-label={t('share.action')} title={t('share.action')} onClick={() => setSharing(true)}><PopupIcon name="share" /></button> : null}
      </div> : null}
      {editError ? <EntryEditError client={workspaceClient} error={editError} fallback="workspace.error" /> : null}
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
      {isGrantableEntryType(entry.type) ? <button className="detail-link" onClick={onGrants}>
        <PopupIcon name="agent" />
        {t('workspace.grants')}
        <PopupIcon name="chevron" />
      </button> : null}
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
      <DeleteEntryAction entry={entry} client={client} onDeleted={() => setDeleted(true)} />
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
