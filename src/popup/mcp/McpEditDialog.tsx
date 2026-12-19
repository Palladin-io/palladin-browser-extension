import { useState } from 'react';
import { ENTRY_TYPE_KEY, ENTRY_TYPE_MCP, type EntryMetadata } from '../../background/vault/entry-metadata';
import { MCP_EXTRA_HEADER_CHOICES, type McpExtraHeaderChoice, type McpServerView } from '../../shared/workspace/mcp';
import { readMcpSource } from '../../shared/workspace/mcp-source';
import { hidesMcpQuery } from '../../shared/workspace/mcp-url';
import { Button } from '../components/Button';
import { DangerNotice } from '../components/DangerNotice';
import { EntryIconPicker } from '../components/EntryIconPicker';
import { FilterSelect } from '../components/FilterSelect';
import { EntryField } from '../entries/AddEntryForm';
import { useI18n, type TranslationKey } from '../i18n';
import { WorkspaceClientError, type WorkspaceClient } from '../workspace/client';
import { requestMcpAccess } from './access';
import { McpChangeDialog } from './McpChangeDialog';
import { McpDialog } from './McpDialog';
import { McpRecipientChanged } from './McpRecipientChanged';
import { plainText } from './SuppliedText';

/** A new address of a sign-in, or another kind of authentication, goes on in the add form; everything else is saved here. */
export function McpEditDialog({ entry, server, entries, client, onClose, onSaved, onConnect }: {
  entry: EntryMetadata;
  server: McpServerView;
  entries: readonly EntryMetadata[];
  client: WorkspaceClient;
  onClose(): void;
  onSaved(): void;
  onConnect(): void;
}): React.JSX.Element {
  const { t } = useI18n();
  // What the member saw when the form opened. A newer revision must not slip under the typed values.
  const [shown] = useState(server);
  const [name, setName] = useState(entry.name);
  const [description, setDescription] = useState(shown.description ?? '');
  const [icon, setIcon] = useState<{ icon?: string; color?: string } | null>(null);
  const [url, setUrl] = useState(shown.url);
  const [authKind, setAuthKind] = useState(shown.authKind);
  const [headerName, setHeaderName] = useState(shown.headerName ?? '');
  const [keyEntryId, setKeyEntryId] = useState(shown.apiKeyEntryId ?? '');
  const [confirmHost, setConfirmHost] = useState<string | null>(null);
  const [extraHeaders, setExtraHeaders] = useState<McpExtraHeaderChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TranslationKey | null>(null);
  const [changedAgent, setChangedAgent] = useState<string | null>(null);
  const { vaultId, id: entryId } = entry;
  const keyEntries = entries.filter(item => item.type === ENTRY_TYPE_KEY && item.vaultId === vaultId);
  const keepsHeaderAuth = shown.authKind === 'header' && authKind === 'header';
  const urlChanged = url.trim() !== shown.url;
  const keyChanged = keyEntryId !== shown.apiKeyEntryId;
  const needsConnect = authKind !== shown.authKind || (authKind === 'oauth' && urlChanged);
  const headerChanged = keepsHeaderAuth && (urlChanged || keyChanged || headerName.trim() !== shown.headerName);
  const hasExtraHeaders = shown.extraHeaderNames.length > 0;
  const changed = needsConnect || headerChanged || icon !== null || name.trim() !== entry.name || description.trim() !== (shown.description ?? '');

  function submit() {
    const address = readMcpSource(url).servers[0];
    if (urlChanged && (!address || hidesMcpQuery(url))) {
      setError(readMcpSource(url).rejected[0]?.reason === 'local-url' ? 'mcp.sourceLocal' : 'mcp.urlInvalid');
      return;
    }
    const host = new URL(address?.url ?? shown.url).host;
    // The same key or extra headers would reach a host the member has not given them to.
    const reachesNewHost = host !== new URL(shown.url).host && (hasExtraHeaders || (headerChanged && !keyChanged));
    if ((needsConnect || headerChanged) && reachesNewHost && !confirmHost) { setExtraHeaders(null); setConfirmHost(host); return; }
    const edit = { vaultId, entryId, revision: shown.revision, name: name.trim(), description: description.trim(),
      ...(icon ? { icon: icon.icon ?? null, color: icon.color ?? null } : {}), ...(confirmHost && extraHeaders ? { extraHeaders } : {}) };
    setBusy(true); setError(null);
    void (needsConnect ? connect(edit) : client.send({ type: 'workspace/mcp-edit', ...edit,
      ...(headerChanged ? { header: { url: url.trim(), name: headerName.trim(), keyEntryId, ...(confirmHost && !keyChanged ? { confirmedHost: confirmHost } : {}) } } : {}) }).then(onSaved))
      .catch((cause: unknown) => {
        setConfirmHost(null); setBusy(false); setError(failureOf(cause));
        setChangedAgent(cause instanceof WorkspaceClientError && cause.code === 'recipient-changed' ? cause.agentId ?? null : null);
      });
  }
  async function connect(edit: { vaultId: string; entryId: string; revision: string; name: string; description: string; icon?: string | null; color?: string | null; extraHeaders?: McpExtraHeaderChoice }) {
    const started = client.send({ type: 'workspace/mcp-edit-connect', ...edit, url: url.trim(), authKind });
    const allowed = requestMcpAccess([url.trim()]);
    const flow = await started;
    if (await allowed) { onConnect(); return; }
    if (flow) await client.send({ type: 'workspace/mcp-add-step', flowId: flow.flowId, action: 'discard' });
    setConfirmHost(null); setBusy(false); setError('mcp.accessNeeded');
  }

  return (
    <McpDialog title={t('mcp.edit')} busy={busy} onClose={onClose} footer={<>
      <Button variant="subtle" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
      <Button loading={busy} disabled={busy || !changed || !name.trim() || !url.trim() || (keepsHeaderAuth && (!headerName.trim() || !keyEntryId))} onClick={submit}>
        {t(needsConnect ? 'mcp.continue' : 'common.save')}
      </Button>
    </>}>
      <div className="entry-create-name">
        <EntryIconPicker value={icon ?? { ...(entry.icon ? { icon: entry.icon } : {}), ...(entry.color ? { color: entry.color } : {}) }} onChange={setIcon} type={ENTRY_TYPE_MCP} disabled={busy} />
        <EntryField label={t('entry.label')} value={name} onChange={setName} required maxLength={256} autoComplete="off" />
      </div>
      <EntryField label={t('field.description')} value={description} onChange={setDescription} maxLength={500} autoComplete="off" />
      <EntryField label={t('mcp.url')} value={url} onChange={value => { setUrl(value); setError(null); }} required maxLength={2048} autoComplete="off" />
      <div className="capture-username-choice">
        <span className="field-label">{t('mcp.authentication')}</span>
        <FilterSelect floating aria-label={t('mcp.authentication')} value={authKind} disabled={busy} onValueChange={value => setAuthKind(value as McpServerView['authKind'])}>
          <option value="oauth">{t('mcp.auth.oauth')}</option>
          <option value="header">{t('mcp.auth.header')}</option>
        </FilterSelect>
      </div>
      {keepsHeaderAuth ? <>
        <EntryField label={t('mcp.headerName')} value={headerName} onChange={setHeaderName} required maxLength={128} autoComplete="off" />
        <div className="capture-username-choice">
          <span className="field-label">{t('mcp.keyEntry')}</span>
          <FilterSelect floating aria-label={t('mcp.keyEntry')} value={keyEntryId} disabled={busy} onValueChange={setKeyEntryId}>
            {keyEntries.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </FilterSelect>
        </div>
      </> : null}
      {changedAgent ? <McpRecipientChanged client={client} agentId={changedAgent} />
        : error ? <p className="entry-status vault-error" role="alert">{t(error)}</p> : null}
      {confirmHost ? (
        <McpChangeDialog title={t('mcp.hostChange.changeTitle', { name: plainText(entry.name) })} confirmLabel={t(needsConnect ? 'mcp.continue' : 'common.save')} busy={busy} confirmDisabled={hasExtraHeaders && !extraHeaders}
          current={{ label: t('mcp.hostChange.current'), value: new URL(shown.url).host }} next={{ label: t('mcp.hostChange.new'), value: confirmHost }}
          onConfirm={submit} onCancel={() => setConfirmHost(null)}>
          {hasExtraHeaders ? (
            <div className="detail-fields">
              <div className="detail-field mcp-header-choice">
                <span><small>{t('mcp.extraHeaders')}</small><span className="detail-field-value">{shown.extraHeaderNames.join(', ')}</span></span>
                <div className="grant-duration" role="group" aria-label={t('mcp.extraHeaders')}><div className="grant-duration-grid mcp-key-mode">
                  {MCP_EXTRA_HEADER_CHOICES.map(choice => (
                    <button key={choice} type="button" aria-pressed={extraHeaders === choice} disabled={busy} onClick={() => setExtraHeaders(choice)}>{t(`mcp.hostChange.headers.${choice}`)}</button>
                  ))}
                </div></div>
              </div>
            </div>
          ) : null}
          {needsConnect || keyChanged ? null : <DangerNotice title={t('mcp.apiKey')}>{t('mcp.hostChange.keyWarning', { host: confirmHost })}</DangerNotice>}
        </McpChangeDialog>
      ) : null}
    </McpDialog>
  );
}

function failureOf(error: unknown): TranslationKey {
  const code = error instanceof WorkspaceClientError ? error.code : null;
  return code === 'recipient-changed' ? 'mcp.recipientChanged' : code === 'older-data' ? 'mcp.olderData' : code === 'conflict' ? 'mcp.changedMeanwhile' : code === 'forbidden' ? 'mcp.editForbidden' : 'mcp.saveFailed';
}
