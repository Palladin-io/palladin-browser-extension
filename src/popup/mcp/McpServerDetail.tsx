import { useCallback, useEffect, useRef, useState } from 'react';
import { configuredPanelUrl } from '@shared/config/web-app';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { McpReconnectError, McpServerView, McpSetting, McpToolAccess, McpToolClassification, McpToolView } from '../../shared/workspace/mcp';
import { DeleteEntryAction } from '../components/DeleteEntryAction';
import { ScopeHeader } from '../components/EntryScopeHeader';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { PopupIcon } from '../components/PopupIcon';
import { RelativeTime } from '../components/RelativeTime';
import { useI18n, type TranslationKey } from '../i18n';
import type { VaultClient } from '../vault/client';
import type { WorkspaceClient } from '../workspace/client';
import { WorkspaceError } from '../workspace/WorkspaceError';
import { Button } from '../components/Button';
import { DangerNotice } from '../components/DangerNotice';
import { McpChangeDialog } from './McpChangeDialog';
import { McpEditDialog } from './McpEditDialog';
import { McpOlderDataNotice } from './McpOlderDataNotice';
import { McpRecipientChanged } from './McpRecipientChanged';
import { McpServerIcon } from './McpServerRow';
import { McpToolBrowser } from './McpToolBrowser';
import { revealAlert } from './reveal-alert';
import { useMcpReconnect } from './useMcpReconnect';
import { plainText, SuppliedText } from './SuppliedText';

// Private-use sentinel so the translated sentence can place the bold tool name anywhere.
const TOOL_TOKEN = '';

const RECONNECT_ERRORS: Record<McpReconnectError, TranslationKey> = {
  failed: 'mcp.reconnectFailed', denied: 'mcp.signInDenied', 'access-needed': 'mcp.accessNeeded', 'sign-in-unsupported': 'mcp.signInUnsupported', 'account-mismatch': 'mcp.account.other', 'older-data': 'mcp.olderData', 'recipient-changed': 'mcp.recipientChanged',
};

export function McpServerDetail({ entry, entries, client, vaultClient, onBack, onGrants, onLogs, onOpenEntry, onEditConnection }: {
  entry: EntryMetadata;
  /** Names the linked API key and sign-in Entries. */
  entries: readonly EntryMetadata[];
  client: WorkspaceClient;
  vaultClient: VaultClient;
  onBack(): void;
  onGrants(): void;
  onLogs(): void;
  onOpenEntry(entry: EntryMetadata): void;
  /** The worker holds the changed connection; the add form goes on with it. */
  onEditConnection(): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [server, setServer] = useState<McpServerView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<'mcp.access.changeFailed' | 'mcp.settingFailed' | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [classified, setClassified] = useState<{ tool: string; from: McpToolAccess; to: McpToolAccess } | 'saving' | null>(null);
  const [deleted, setDeleted] = useState(false);
  const loadRun = useRef(0);
  const { vaultId, id: entryId, updatedAt } = entry;

  const load = useCallback(async () => {
    const run = ++loadRun.current;
    try {
      const view = await client.send({ type: 'workspace/mcp-server', vaultId, entryId });
      if (run === loadRun.current) { setServer(view); setError(null); }
    } catch (cause) {
      if (run === loadRun.current) setError(cause);
    }
  }, [client, vaultId, entryId]);
  useEffect(() => { void load(); return () => { loadRun.current += 1; }; }, [load, updatedAt]);

  async function setSetting(viewId: string, setting: McpSetting, enabled: boolean) {
    setActionError(null); setSaving(true);
    try { await client.send({ type: 'workspace/mcp-setting', vaultId, entryId, viewId, setting, enabled }); }
    catch { setActionError('mcp.settingFailed'); }
    // Also after a failure: another member may have changed the server, and the next write needs the current revision.
    await load();
    setSaving(false);
  }
  async function classify(viewId: string, tool: McpToolView, access: McpToolClassification | null) {
    setActionError(null); setSaving(true); setClassified('saving');
    let outcome: typeof classified = null;
    try {
      await client.send({ type: 'workspace/mcp-classify-tool', vaultId, entryId, viewId, tool: tool.name, access });
      outcome = { tool: tool.name, from: tool.access, to: access ?? tool.serverAccess };
    } catch { setActionError('mcp.access.changeFailed'); }
    await load();
    setClassified(outcome); setSaving(false);
  }

  const { view: reconnect, send: sendReconnect, start: startReconnect } = useMcpReconnect(client, entry, server, load);
  if (deleted) return <p className="entry-status" role="status">{t('vault.deleted')}</p>;

  if (toolsOpen && server) return (
    // Its own key: the section scrolls, and the list must open at its top.
    <section key="tools" className="entry-detail" aria-label={`${t('mcp.tools')} · ${plainText(entry.name)}`}>
      <div className="workspace-toolbar mcp-tools-header">
        <ScopeHeader name={plainText(entry.name)} onBack={() => { setToolsOpen(false); setClassified(null); setActionError(null); }} icon={<McpServerIcon entry={entry} />} />
      </div>
      {error ? <WorkspaceError error={error} /> : null}
      {actionError ? <ActionError>{t(actionError)}</ActionError> : null}
      {classified === 'saving' ? <p className="entry-status mcp-classified-status" role="status">{t('mcp.access.saving')}</p>
        : classified ? <p className="entry-status mcp-classified-status" role="status">
          {t('mcp.access.changed', { tool: TOOL_TOKEN, from: t(`mcp.access.${classified.from}`), to: t(`mcp.access.${classified.to}`) })
            .split(TOOL_TOKEN).flatMap((part, index) => index ? [<strong key={index}><SuppliedText>{classified.tool}</SuppliedText></strong>, part] : [part])}
        </p> : null}
      {server.tools
        ? <McpToolBrowser tools={server.tools} skippedToolCount={server.skippedToolCount} titleId="mcp-tools-title" disabled={saving}
          onClassify={server.canChangePolicy && !server.olderThanSeen ? (tool, access) => void classify(server.viewId, tool, access) : undefined} />
        : <p className="entry-status vault-error" role="alert">{t('mcp.toolsFailed')}</p>}
    </section>
  );

  const linked = (label: TranslationKey, linkedId: string | null) => linkedId
    ? <LinkedEntryField label={t(label)} entryId={linkedId} entry={entries.find(item => item.id === linkedId && item.vaultId === vaultId)} onOpen={onOpenEntry} /> : null;
  return (
    <section className="entry-detail" aria-label={t('detail.title')}>
      <button className="link-btn detail-back" onClick={onBack}><PopupIcon name="back" />{t('common.back')}</button>
      <div className="detail-heading entry-identity-card">
        <McpServerIcon entry={entry} />
        <div className="detail-identity">
          <h2 title={plainText(entry.name)}><SuppliedText>{entry.name}</SuppliedText></h2>
          <p>{entry.vaultName}</p>
        </div>
        {/* A refused API key is replaced by another one, which is an edit. */}
        {server && server.connectionState !== 'connected' && (server.signInOrigins || server.authKind === 'header')
          ? <Button variant="contrast" loading={reconnect?.phase === 'running'} disabled={reconnect?.phase === 'running' || server.olderThanSeen}
            onClick={server.authKind === 'header' ? () => setEditing(true) : startReconnect}>{t('mcp.reconnect')}</Button>
          : null}
        {server ? <button type="button" className="toolbar-icon" aria-label={t('mcp.edit')} title={t('mcp.edit')} disabled={server.olderThanSeen} onClick={() => setEditing(true)}><PopupIcon name="edit" /></button> : null}
      </div>
      {editing && server ? <McpEditDialog entry={entry} server={server} entries={entries} client={client} onClose={() => setEditing(false)} onConnect={onEditConnection}
        onSaved={() => { setEditing(false); void load(); }} /> : null}
      {reconnect?.phase === 'account-mismatch' ? (
        <McpChangeDialog title={t('mcp.account.changeTitle', { name: plainText(entry.name) })} confirmLabel={t('mcp.account.change')} busy={false}
          current={{ label: t('mcp.account.current'), value: reconnect.currentAccount ?? t('mcp.account.unknown') }}
          next={{ label: t('mcp.account.new'), value: reconnect.newAccount ?? t('mcp.account.unknown') }}
          onConfirm={() => sendReconnect('confirm')} onCancel={() => sendReconnect('dismiss')}>
          <DangerNotice title={t('mcp.reconnect')}>{t('mcp.account.cancelWarning', { name: plainText(entry.name) })}</DangerNotice>
        </McpChangeDialog>
      ) : null}
      {reconnect?.phase === 'connected' && reconnect.previousSessionMayRemain ? <div className="danger-notice" data-tone="warning" role="alert">
        <h3><span>{t('mcp.previousSession.title')}</span>
          <button type="button" className="toolbar-icon" aria-label={t('mcp.previousSession.dismiss')} onClick={() => sendReconnect('dismiss')}>×</button></h3>
        <p>{t('mcp.previousSession.end', { name: plainText(entry.name) })}</p>
      </div> : null}
      {server?.olderThanSeen ? <McpOlderDataNotice /> : null}
      {reconnect?.phase === 'failed' && reconnect.agentId ? <McpRecipientChanged client={client} agentId={reconnect.agentId} />
        : reconnect?.phase === 'failed' ? <ActionError>{t(RECONNECT_ERRORS[reconnect.error])}</ActionError> : null}
      {server && server.connectionState !== 'connected' && server.authKind === 'oauth' && !server.signInOrigins
        ? <p className="entry-status mcp-classified-status" role="status">{t('mcp.signInElsewhere')}</p> : null}
      {error ? <WorkspaceError error={error} /> : null}
      {actionError ? <ActionError>{t(actionError)}</ActionError> : null}
      <div className="detail-fields">
        {server?.description ? <Field label={t('field.description')}>{server.description}</Field> : null}
        {entry.host ? <Field label={t('mcp.host')}>{entry.host}</Field> : null}
        {server ? <>
          <Field label={t('mcp.url')}>{server.url}</Field>
          {server.signInHost && server.signInHost !== entry.host ? <Field label={t('mcp.signInHost')}>{server.signInHost}</Field> : null}
          <Field label={t('mcp.authentication')}>{t(`mcp.auth.${server.authKind}`)}</Field>
          {server.scopes.length ? <Field label={t('mcp.grantedScopes')}>{server.scopes.join(', ')}</Field> : null}
          {linked('mcp.apiKey', server.apiKeyEntryId)}
          {server.headerPrefix?.trim() ? <Field label={t('mcp.headerPrefix')}>{server.headerPrefix.trim()}</Field> : null}
          {server.extraHeaderNames.length ? <Field label={t('mcp.extraHeaders')}>{server.extraHeaderNames.join(', ')}</Field> : null}
          <div className="detail-field"><span><small>{t('mcp.status')}</small>
            <span className="detail-field-value" data-attention={server.connectionState === 'reconnectRequired' || undefined}>{t(`mcp.status.${server.connectionState}`)}</span></span></div>
          {server.authKind === 'oauth' ? <Field label={t('mcp.lastRefresh')}>{server.lastRefreshedAt ? <RelativeTime value={server.lastRefreshedAt} /> : t('mcp.never')}</Field> : null}
          {server.autoRefresh === false ? <Field label={t('mcp.refresh')}>{t('mcp.noAutoRefresh')}</Field> : null}
          {linked('mcp.signInCredential', server.signInEntryId)}
          {(['agentsCanReconnect', 'autoApproveToolChanges'] as const).map(setting => (
            <SettingToggle key={setting} label={t(`mcp.${setting}`)} checked={server[setting]} disabled={saving || !server.canChangePolicy || server.olderThanSeen}
              onChange={enabled => void setSetting(server.viewId, setting, enabled)} />
          ))}
        </> : null}
      </div>
      {!server && !error ? <LoadingSkeleton /> : null}
      <div className="detail-navigation">
        {server ? (
          <button className="detail-link" onClick={() => { setActionError(null); setToolsOpen(true); }}><PopupIcon name="script" />{t('mcp.tools')}
            {server.tools ? <span className="detail-link-value">{server.tools.length}</span> : null}<PopupIcon name="chevron" /></button>
        ) : null}
        <button className="detail-link" onClick={onGrants}><PopupIcon name="agent" />{t('workspace.grants')}<PopupIcon name="chevron" /></button>
        <button className="detail-link" onClick={onLogs}><PopupIcon name="logs" />{t('workspace.logs')}<PopupIcon name="chevron" /></button>
        <button className="detail-link" onClick={() => void configuredPanelUrl(`/vaults/${encodeURIComponent(vaultId)}/entries/${encodeURIComponent(entryId)}`)
          .then(url => chrome.tabs.create({ url })).catch(() => {})}>
          <PopupIcon name="external" />{t('vault.openWebPanel')}<PopupIcon name="chevron" />
        </button>
        <DeleteEntryAction entry={entry} client={vaultClient} onDeleted={() => setDeleted(true)} />
      </div>
    </section>
  );
}

/** Above the fields, so it comes into view when the member acted further down. */
function ActionError({ children }: { children: string }): React.JSX.Element {
  return <p ref={revealAlert} className="entry-status vault-error" role="alert">{children}</p>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return <div className="detail-field"><span><small>{label}</small><span className="detail-field-value">{children}</span></span></div>;
}

function LinkedEntryField({ label, entryId, entry, onOpen }: {
  label: string; entryId: string; entry: EntryMetadata | undefined; onOpen(entry: EntryMetadata): void;
}): React.JSX.Element {
  if (!entry) return <Field label={label}>{`${entryId.slice(0, 8)}…${entryId.slice(-6)}`}</Field>;
  return (
    <div className="detail-field"><span><small>{label}</small>
      <button type="button" className="link-btn detail-field-value" onClick={() => onOpen(entry)}>{entry.name}</button></span></div>
  );
}

function SettingToggle({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled: boolean; onChange(enabled: boolean): void;
}): React.JSX.Element {
  const { t } = useI18n();
  return (
    <div className="detail-field"><span><small>{label}</small>
      <span className="detail-field-value">{t(checked ? 'mcp.on' : 'mcp.off')}</span></span>
      <span className="field-actions">
        <button type="button" className="shared-unlock-toggle" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)}>
          <span aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
