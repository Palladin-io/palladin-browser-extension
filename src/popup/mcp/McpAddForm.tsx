import { useEffect, useState } from 'react';
import { configuredPanelUrl } from '@shared/config/web-app';
import { ENTRY_TYPE_KEY, ENTRY_TYPE_MCP, type EntryMetadata } from '../../background/vault/entry-metadata';
import { MAX_MCP_SOURCE, type WorkspaceCommand } from '../../shared/workspace/commands';
import type { McpAddError, McpAddView } from '../../shared/workspace/mcp-add';
import { keyAuth, readMcpSource } from '../../shared/workspace/mcp-source';
import { Button } from '../components/Button';
import { EntryIcon } from '../components/EntryIcon';
import { EntryIconPicker } from '../components/EntryIconPicker';
import { FilterSelect } from '../components/FilterSelect';
import { PopupIcon } from '../components/PopupIcon';
import { RelativeTime } from '../components/RelativeTime';
import { Spinner } from '../components/Spinner';
import { EntryField, EntryTextArea, type EntryType } from '../entries/AddEntryForm';
import { useI18n, type TranslationKey } from '../i18n';
import type { WorkspaceClient } from '../workspace/client';
import { hasMcpAccess, removeMcpAccess, requestMcpAccess } from './access';
import { McpRecipientChanged } from './McpRecipientChanged';
import { revealAlert } from './reveal-alert';
import { McpToolBrowser } from './McpToolBrowser';
import { useMcpHostIcon } from './useMcpHostIcon';
import { SuppliedText } from './SuppliedText';

type AddCommand = Extract<WorkspaceCommand, { type: `workspace/mcp-add-${string}` }>;
type StepAction = Extract<AddCommand, { type: 'workspace/mcp-add-step' }>['action'];
interface KeyDraft { headerName?: string; value?: string; mode: 'new' | 'existing'; entryId?: string }

const POLL_MS = 500;
const ERRORS: Record<McpAddError, TranslationKey> = {
  'detect-failed': 'mcp.detectFailed', 'auth-not-required': 'mcp.authNotRequired', 'sign-in-unsupported': 'mcp.signInUnsupported', 'access-needed': 'mcp.accessNeeded',
  'connect-failed': 'mcp.connectFailed', 'tools-failed': 'mcp.toolsFailed', 'tools-too-many': 'mcp.tooManyTools', 'save-failed': 'mcp.saveFailed', 'changed-meanwhile': 'mcp.changedMeanwhile', 'older-data': 'mcp.olderData', 'recipient-changed': 'mcp.recipientChanged', forbidden: 'mcp.editForbidden',
};
const isRunning = (view: McpAddView | null): boolean => view !== null && (view.busy !== null || view.step === 'waiting' || (view.step === 'detecting' && !view.error));

/**
 * Adds an MCP server. The permission prompt and the sign-in window close the popup, so the worker holds the flow and
 * this form only shows its view; `resume` is the view of a flow that went on without the popup, or of an edited server.
 */
export function McpAddForm({ client, resume, entries, onBack, onTypeChange, onSaved }: {
  client: WorkspaceClient;
  resume: McpAddView | null;
  entries: readonly EntryMetadata[];
  onBack(): void;
  onTypeChange(type: EntryType): void;
  onSaved(entry: { vaultId: string; entryId: string }): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [view, setView] = useState(resume);
  const [source, setSource] = useState('');
  const [error, setError] = useState<TranslationKey | null>(null);
  const [key, setKey] = useState<KeyDraft>({ mode: 'new' });
  const [keyEdited, setKeyEdited] = useState(false);
  const [chosenIcon, setChosenIcon] = useState<{ icon?: string; color?: string } | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const running = isRunning(view);
  // A stored server that could not be read stays on the same card; its address belongs to the edit form.
  const step = !view || (view.step === 'detecting' && view.error && !view.editing) ? 'url' : keyEdited && view.step.startsWith('apikey') ? 'apikey' : view.step;

  useEffect(() => {
    if (!running) return;
    let active = true;
    const timer = setInterval(() => {
      client.send({ type: 'workspace/mcp-add-state' }).then(next => { if (active) setView(next); }).catch(() => undefined);
    }, POLL_MS);
    return () => { active = false; clearInterval(timer); };
  }, [client, running]);
  const saved = view?.saved ?? null;
  useEffect(() => {
    if (!saved || !view) return;
    void client.send({ type: 'workspace/mcp-add-step', flowId: view.flowId, action: 'discard' }).catch(() => undefined);
    onSaved(saved);
  }, [saved]);

  async function send(command: AddCommand, failure: TranslationKey): Promise<McpAddView | null> {
    setError(null);
    try {
      const next = await client.send(command);
      setView(next);
      return next;
    } catch {
      setError(failure);
      return null;
    }
  }
  const act = (action: StepAction, failure: TranslationKey = 'mcp.connectFailed') => view
    ? send({ type: 'workspace/mcp-add-step', flowId: view.flowId, action }, failure) : Promise.resolve(null);

  const read = readMcpSource(source);
  const typed = read.servers[0];
  function detect() {
    if (!typed) {
      const reason = read.rejected[0]?.reason;
      setError(reason === 'local-url' ? 'mcp.sourceLocal' : reason === 'stdio' ? 'mcp.sourceStdio' : 'mcp.sourceInvalid');
      return;
    }
    setKey({ mode: 'new' }); setKeyEdited(false); setNameDraft(null);
    const started = send({ type: 'workspace/mcp-add-start', source }, 'mcp.detectFailed');
    const origins = [typed.url];
    const had = hasMcpAccess(origins);
    void requestMcpAccess(origins).then(async allowed => {
      const flow = await started;
      // No flow will give back what this click was allowed.
      if (!flow) { if (allowed && !await had) await removeMcpAccess(origins); return; }
      if (allowed) return;
      await client.send({ type: 'workspace/mcp-add-step', flowId: flow.flowId, action: 'discard' }).catch(() => undefined);
      setView(null); setError('mcp.accessNeeded');
    });
  }
  function acceptOffer() {
    if (!view) return;
    const started = act('accept-offer', 'mcp.detectFailed');
    void requestMcpAccess([view.address]).then(async allowed => {
      if (allowed || !await started) return;
      await act('discard');
      setError('mcp.accessNeeded');
    });
  }
  function signIn() {
    if (!view?.signIn) return;
    const started = act('sign-in');
    void requestMcpAccess([...view.signIn.origins, ...view.previousSignInOrigins]).then(async allowed => {
      if (allowed || !await started) return;
      await act('cancel-sign-in');
      setError('mcp.accessNeeded');
    });
  }
  function leave() { void act('discard'); onBack(); }

  const headerName = key.headerName ?? view?.headerName ?? '';
  const pasted = typed?.extraHeaders.find(header => header.name === headerName);
  const pastedKey = typed?.auth?.headerName === headerName ? typed.auth.secret : pasted ? keyAuth(pasted).secret : null;
  const keyValue = key.value ?? pastedKey ?? '';
  const keyEntries = entries.filter(entry => entry.type === ENTRY_TYPE_KEY && entry.vaultId === view?.vaultId);
  const keyEntry = keyEntries.find(entry => entry.id === key.entryId) ?? keyEntries[0];
  // After the popup was closed only the worker still has the typed value.
  const workerHasKey = view?.hasKey === true && key.value === undefined;
  const headerReady = !!headerName.trim() && (key.mode === 'existing' ? !!keyEntry : !!keyValue || workerHasKey);
  function editKey(change: Partial<KeyDraft>) { setKey(current => ({ ...current, ...change })); setKeyEdited(true); setError(null); }
  function testConnection() {
    if (!view) return;
    setKeyEdited(false);
    const tested = send({ type: 'workspace/mcp-add-test', flowId: view.flowId, headerName: headerName.trim(),
      ...(key.mode === 'existing' && keyEntry ? { keyEntryId: keyEntry.id } : key.value !== undefined ? { value: key.value } : {}) }, 'mcp.connectFailed');
    if (view.previousSignInOrigins.length) void requestMcpAccess(view.previousSignInOrigins);
    void tested.then(next => { if (!next) setKeyEdited(true); });
  }

  const host = step === 'url' ? typed?.host ?? '' : view!.host;
  const serviceIcon = useMcpHostIcon(client, host || null);
  const editing = view?.editing ?? null;
  const presentation = chosenIcon ?? (editing?.icon ? { icon: editing.icon, ...(editing.color ? { color: editing.color } : {}) } : serviceIcon ? { icon: serviceIcon } : {});
  const name = nameDraft ?? view?.name ?? '';
  function save() {
    if (!view) return;
    void send({ type: 'workspace/mcp-add-save', flowId: view.flowId, name: name.trim(), keyLabel: t('mcp.keyLabel', { name: name.trim().slice(0, 240) }), ...chosenIcon }, 'mcp.saveFailed');
  }
  function submit() {
    if (step === 'url') detect();
    else if (step === 'offered') acceptOffer();
    else if (step === 'signin' && !view!.signIn?.available) void configuredPanelUrl('/vaults').then(url => chrome.tabs.create({ url })).catch(() => undefined);
    else if (step === 'signin' || step === 'denied' || step === 'waiting') signIn();
    else if (step === 'apikey' || step === 'apikey-failed') testConnection();
    else if (step === 'connected' || step === 'apikey-ok') void act('tools', 'mcp.toolsFailed');
    else if (step === 'tools') save();
  }

  const { signIn: offered = null, connection = null } = view ?? {};
  const busy = view?.busy ?? null;
  const apiKeyStep = step === 'apikey' || step === 'apikey-ok' || step === 'apikey-failed';
  const shownError = error ?? (view?.error ? ERRORS[view.error] : null);
  const field = (label: TranslationKey, value: React.ReactNode) => (
    <div className="detail-field"><span><small>{t(label)}</small><span className="detail-field-value">{value}</span></span></div>
  );
  const serverCard = (
    <div className="detail-fields mcp-server-card">
      <div className="detail-field"><span><small>{t('mcp.host')}</small><span className="detail-field-value">{host}</span></span>
        <EntryIcon name={host} type={ENTRY_TYPE_MCP} {...presentation} /></div>
      {step === 'offered' ? field('mcp.url', view!.address) : null}
      {step === 'detecting' && running ? <div className="detail-field"><span><small>{t('mcp.signInMethod')}</small></span><Spinner /></div> : null}
      {step === 'connected' && connection ? <>
        {field('mcp.status', t('mcp.status.connected'))}
        {connection.account ? field('mcp.account', <SuppliedText>{connection.account}</SuppliedText>) : null}
        {connection.scopes.length ? field('mcp.grantedScopes', connection.scopes.join(', ')) : null}
        {connection.expiresAt ? field('mcp.tokenExpires', <RelativeTime value={connection.expiresAt} />) : null}
        {field('mcp.refresh', t(connection.automaticRefresh ? 'mcp.refreshAutomatic' : 'mcp.noAutoRefresh'))}
      </> : offered && !apiKeyStep && step !== 'offered' ? <>
        {field('mcp.signInMethod', t('mcp.oauth21'))}
        {field('mcp.authorizationServer', offered.authorizationServer)}
        {offered.scopes.length ? field('mcp.requestedScopes', offered.scopes.join(', ')) : null}
      </> : null}
      {view?.extraHeaderNames.length && step !== 'url' && step !== 'detecting' ? field('mcp.extraHeaders', view.extraHeaderNames.join(', ')) : null}
      {step === 'apikey-ok' ? <div className="detail-field"><span><small>{t('mcp.testResult')}</small></span><span className="grant-status" data-status="active">{t('mcp.connectionOk')}</span></div> : null}
    </div>
  );

  return (
    <form className="entry-form" onSubmit={event => { event.preventDefault(); if (busy === null && step !== 'detecting') submit(); }}>
      <div className="entry-create-header">
        <button type="button" className="link-btn" disabled={busy === 'save'} onClick={leave}><PopupIcon name="back" />{t('common.back')}</button>
        {editing ? <strong>{editing.name}</strong> : <FilterSelect aria-label={t('entry.type')} value="mcp" disabled={busy !== null} onValueChange={value => { if (value !== 'mcp') { void act('discard'); onTypeChange(value as EntryType); } }}>
          <option value="credential">{t('entry.typeCredential')}</option>
          <option value="key">{t('entry.typeKey')}</option>
          <option value="script">{t('entry.typeScript')}</option>
          <option value="creditCard">{t('entry.typeCard')}</option>
          <option value="bankAccount">{t('entry.typeBank')}</option>
          <option value="mcp">{t('mcp.server')}</option>
        </FilterSelect>}
      </div>
      <div className="entry-create-scroll"><div className="entry-create-fields"><div className="capture-more-contents"><div>
        {step === 'url' ? <>
          <EntryTextArea label={t('mcp.source')} value={source} onChange={value => { setSource(value); setError(null); if (view) void act('discard'); }} required maxLength={MAX_MCP_SOURCE} monospace />
          {host ? serverCard : null}
        </> : step === 'tools' ? <>
          <div className="entry-create-name">
            <EntryIconPicker value={presentation} onChange={setChosenIcon} type={ENTRY_TYPE_MCP} disabled={busy !== null} />
            <EntryField label={t('entry.label')} value={name} onChange={setNameDraft} required maxLength={256} autoComplete="off" />
          </div>
          <McpToolBrowser tools={view!.tools ?? []} skippedToolCount={view!.skippedToolCount} titleId="mcp-add-tools-title" />
        </> : <>
          {step === 'waiting' ? (
            <div className="detail-fields"><div className="detail-field" role="status"><span><small>{t('mcp.waitingForSignIn')}</small></span><Spinner /></div></div>
          ) : null}
          {step === 'denied' ? <p className="entry-status vault-error" role="alert">{t('mcp.signInDenied')}</p> : null}
          {step === 'apikey-failed' && !shownError ? <p className="entry-status vault-error" role="alert">{t('mcp.connectFailed')}</p> : null}
          {serverCard}
          {step === 'signin' && !offered?.available ? <p className="entry-status" role="status">{t('mcp.signInElsewhere')}</p> : null}
          {apiKeyStep ? <>
            <div className="grant-duration" role="group" aria-label={t('mcp.apiKey')}><div className="grant-duration-grid mcp-key-mode">
              {(['new', 'existing'] as const).map(mode => (
                <button key={mode} type="button" aria-pressed={key.mode === mode} disabled={busy !== null || (mode === 'existing' && !keyEntries.length)}
                  onClick={() => editKey({ mode })}>{t(`mcp.key.${mode}`)}</button>
              ))}
            </div></div>
            {view!.headerOptions ? (
              <div className="capture-username-choice">
                <span className="field-label">{t('mcp.keyHeader')}</span>
                <FilterSelect floating aria-label={t('mcp.keyHeader')} value={headerName} disabled={busy !== null} onValueChange={value => setKeyHeader(value)}>
                  <option value="" disabled>{t('mcp.chooseHeader')}</option>
                  {view!.headerOptions.map(option => <option key={option} value={option}>{option}</option>)}
                </FilterSelect>
              </div>
            ) : <EntryField label={t('mcp.headerName')} value={headerName} onChange={value => editKey({ headerName: value })} required maxLength={128} autoComplete="off" />}
            {key.mode === 'existing' && keyEntry ? (
              <div className="capture-username-choice">
                <span className="field-label">{t('mcp.keyEntry')}</span>
                <FilterSelect floating aria-label={t('mcp.keyEntry')} value={keyEntry.id} disabled={busy !== null} onValueChange={entryId => editKey({ entryId })}>
                  {keyEntries.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                </FilterSelect>
              </div>
            ) : <EntryField revealable label={t('mcp.apiKey')} value={keyValue} onChange={value => editKey({ value })} required={!workerHasKey} maxLength={8192} autoComplete="off" type="password"
              {...(workerHasKey && !keyValue ? { placeholder: '••••••••' } : {})} />}
          </> : null}
        </>}
        {view?.errorAgentId && view.error === 'recipient-changed' ? <McpRecipientChanged client={client} agentId={view.errorAgentId} />
          : shownError ? <p ref={revealAlert} className="entry-status vault-error" role="alert">{t(shownError)}</p> : null}
      </div></div></div></div>
      <div className="entry-create-footer">
        {step === 'waiting' ? <Button variant="subtle" onClick={() => void act('cancel-sign-in')}>{t('common.cancel')}</Button>
          : step === 'signin' || step === 'denied' ? <Button variant="subtle" onClick={() => void act('use-key')}>{t('mcp.useApiKey')}</Button>
            : <Button variant="subtle" disabled={busy === 'save'} onClick={leave}>{t('common.cancel')}</Button>}
        {step === 'url' || step === 'offered' || step === 'detecting' ? <Button type="submit" loading={running} disabled={step === 'detecting'}>{t('mcp.continue')}</Button>
          : step === 'signin' ? <Button type="submit">{t(offered?.available ? 'mcp.connect' : 'vault.openWebPanel')}</Button>
            : step === 'waiting' ? <Button type="submit">{t('mcp.reopenWindow')}</Button>
              : step === 'denied' ? <Button type="submit">{t('mcp.tryAgain')}</Button>
                : step === 'apikey' || step === 'apikey-failed' ? <Button type="submit" loading={busy === 'test'} disabled={!headerReady}>{t('mcp.testConnection')}</Button>
                  : step === 'tools' ? <Button type="submit" loading={busy === 'save'} disabled={!name.trim()}>{t('entry.save')}</Button>
                    : <Button type="submit" loading={busy === 'tools'}>{t('mcp.continue')}</Button>}
      </div>
    </form>
  );

  /** Another pasted header brings its own value. */
  function setKeyHeader(headerName: string) {
    setKey(current => ({ mode: current.mode, headerName, ...(current.entryId ? { entryId: current.entryId } : {}) }));
    setKeyEdited(true); setError(null);
  }
}
