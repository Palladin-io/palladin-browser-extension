import { UpdateNotice } from '../components/UpdateNotice';
import { PendingCaptureView } from '../capture/PendingCaptureView';
import { LoginCaptureSurface } from '../capture/LoginCapturePrompt';
import { TotpCaptureSurface } from '../capture/TotpCapturePrompt';
import { ScrollableTabs } from '../components/ScrollableTabs';
import { SecretCaptureSurface } from '../capture/SecretCapturePrompt';
import { PopupViewProvider, usePopupView } from "../view/PopupView";
import type { PopupViewState, PopupEntryRef } from "../../shared/messaging/popup-view";
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { usePendingGrants } from '../workspace/usePendingGrants';
import { markInboxSeen } from '../workspace/inbox-seen';
import { GrantsPanel } from '../workspace/GrantsPanel';
import { SharingOverview } from '../workspace/SharingOverview';
import { AuditPanel, type AuditTarget } from '../workspace/AuditPanel';
import { createWorkspaceClient } from '../workspace/client';
import type { AgentIdentity } from '../../shared/workspace/contracts';
import { Header } from '../components/Header';
import { PopupIcon } from '../components/PopupIcon';
import { EntryDetail } from '../components/EntryDetail';
import { McpServerDetail } from '../mcp/McpServerDetail';
import { ENTRY_MCP } from '../vault/entry-type';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { AddEntryForm, type EntryType } from '../entries/AddEntryForm';
import { McpAddForm } from '../mcp/McpAddForm';
import { useMcpHandover } from '../mcp/useMcpHandover';
import type { McpAddView } from '../../shared/workspace/mcp-add';
import { createCaptureClient, type CaptureClient } from '../capture/client';
import { useCapturePrompt } from '../capture/useCapturePrompt';
import { Button } from '../components/Button';
import { EntryList } from '../components/EntryList';
import { Spinner } from '../components/Spinner';
import { SearchBar } from '../components/SearchBar';
import { GeneratorPanel } from '../generator/GeneratorPanel';
import { createVaultClient, type VaultClient } from '../vault/client';
import { filterEntries } from '../vault/filter';
import { ENTRY_CREDENTIAL, ENTRY_CREDIT_CARD, ENTRY_KEY, ENTRY_PASSKEY, ENTRY_SCRIPT } from '../vault/entry-type';
import { FilterSelect } from '../components/FilterSelect';
import { useVaultList } from '../vault/useVaultList';
import { OneClickSiteEntries } from './OneClickSettings';
import { configuredPanelUrl } from '@shared/config/web-app';
import { useI18n } from '../i18n';
import { ShareSavePrompt, usePendingShareSave } from '../share-save/ShareSavePrompt';

/**
 * The unlocked home: search, the entries for the current site, and the full
 * vault list — plus the two session actions in a compact footer. The vault
 * client is injectable so the screen is testable against a fake command channel
 * with no live `chrome`; the search bar and footer stay visible while the list
 * region loads (skeleton is scoped to the list only).
 */
export interface UnlockedScreenProps {
  settings?: React.ReactNode;
  onLock(): Promise<void>;
  onSignOut(): Promise<void>;
  /**
   * Value-free worker/tab invalidation. It refreshes only the local list view;
   * the screen itself stays mounted so search, expansion and scroll survive.
   */
  viewRevision?: number;
  shareRevision?: number;
  /** Injected in tests; defaults to the real `chrome.runtime` vault channel. */
  vaultClient?: VaultClient;
  /** Injected in tests; defaults to the worker-owned capture prompt channel. */
  captureClient?: CaptureClient;
}

export function UnlockedScreen(props: UnlockedScreenProps): React.JSX.Element {
  return <PopupViewProvider><UnlockedContent {...props} /></PopupViewProvider>;
}

function UnlockedContent({
  settings,
  onLock,
  onSignOut,
  viewRevision = 0,
  shareRevision = 0,
  vaultClient,
  captureClient,
}: UnlockedScreenProps): React.JSX.Element {
  const { t } = useI18n();
  const client = useMemo(
    () => vaultClient ?? createVaultClient(),
    [vaultClient],
  );
  const promptClient = useMemo(
    () => captureClient ?? createCaptureClient(),
    [captureClient],
  );
  const [auditTarget, setAuditTarget] = useState<AuditTarget | undefined>();
  const [grantAgent, setGrantAgent] = useState<AgentIdentity | null>(null);
  const workspaceClient = useMemo(() => createWorkspaceClient(), []);
  const pendingGrants = usePendingGrants(workspaceClient);
  const capture = useCapturePrompt(promptClient);
  const list = useVaultList(client, viewRevision);
  const navigation = usePopupView()!;
  const { query, vaultFilter, view, selected, scope } = navigation.state;
  const [addType, setAddType] = useState<EntryType | 'mcp'>('credential');
  const [mcpResume, setMcpResume] = useState<McpAddView | null>(null);
  useEffect(() => {
    if (view !== 'add-entry') { setAddType('credential'); setMcpResume(null); return; }
    let active = true;
    // A permission or sign-in window closes the popup; the worker still has the server being added.
    workspaceClient.send({ type: 'workspace/mcp-add-state' })
      .then(state => { if (active && state) { setMcpResume(state); setAddType('mcp'); } })
      .catch(() => undefined);
    return () => { active = false; };
  }, [view, workspaceClient]);
  useMcpHandover(workspaceClient, view === 'add-entry', ({ open, offered }) => {
    if (offered) setView('add-entry');
    else if (open) navigation.update({ view: 'vault', query: '', vaultFilter: null, scope: null, selected: { id: open.entryId, vaultId: open.vaultId } });
  });
  const hasMcpServers = list.all.some(entry => entry.type === ENTRY_MCP);
  const [needsReconnect, setNeedsReconnect] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!hasMcpServers) return;
    let active = true;
    // Without an answer the list shows no state rather than a wrong one.
    workspaceClient.send({ type: 'workspace/mcp-servers' })
      .then(({ reconnectRequired }) => { if (active) setNeedsReconnect(new Set(reconnectRequired.map(({ vaultId, entryId }) => `${vaultId}:${entryId}`))); })
      .catch(() => { if (active) setNeedsReconnect(new Set()); });
    return () => { active = false; };
  }, [hasMcpServers, workspaceClient, viewRevision]);
  useEffect(() => { if (view === 'grants') markInboxSeen(); }, [view, pendingGrants.revision]);
  useEffect(() => { if (view !== 'grants') setGrantAgent(null); }, [view]);
  const setQuery = (query: string) => navigation.update({ query, scrollTop: 0, visibleCount: 100 });
  const setVaultFilter = (value: string[] | null | ((previous: string[] | null) => string[] | null)) =>
    navigation.update({ vaultFilter: typeof value === 'function' ? value(vaultFilter) : value, scrollTop: 0, visibleCount: 100 });
  const setView = (view: PopupViewState['view']) => { setAuditTarget(undefined); navigation.update({ view }); };
  const showLogs = (target: AuditTarget) => {
    setAuditTarget(target);
    navigation.update({ view: 'logs', scope: target.entryId ? { id: target.entryId, vaultId: target.vaultId } : null });
  };
  const entryRef = (entry: PopupEntryRef | null) => entry ? { id: entry.id, vaultId: entry.vaultId } : null;
  const setSelected = (entry: PopupEntryRef | null) => navigation.update({ selected: entryRef(entry) });
  const setScope = (entry: PopupEntryRef | null) => navigation.update({ scope: entryRef(entry) });
  const restoreScroll = useCallback((node: HTMLDivElement | null) => {
    if (node) node.scrollTop = navigation.state.scrollTop;
  }, [navigation.state.scrollTop, selected]);
  const vaultOptions = useMemo(() => [...new Map(list.all.map(entry => [entry.vaultId, entry.vaultName])).entries()], [list.all]);
  const [typeFilter, setTypeFilter] = useState<string[]>([]);
  const pendingShare = usePendingShareSave(shareRevision);
  const [heldShare, setHeldShare] = useState<typeof pendingShare>(null);
  const [shareDismissed, setShareDismissed] = useState<string | null>(null);
  useEffect(() => {
    if (pendingShare && heldShare && pendingShare.id !== heldShare.id) setHeldShare(null);
  }, [pendingShare, heldShare]);
  const visibleShare = pendingShare ?? heldShare;

  const current = selected
    ? (list.all.find(
        (entry) =>
          entry.id === selected.id && entry.vaultId === selected.vaultId,
      ) ?? null)
    : null;
  const selectedId = current ? `${current.vaultId}:${current.id}` : undefined;

  const searching = query.trim().length > 0;
  const results = useMemo(
    () => filterEntries(list.all, query).filter(entry => (vaultFilter === null || vaultFilter.includes(entry.vaultId))
      && (typeFilter.length === 0 || typeFilter.includes(String(entry.type)))),
    [list.all, query, vaultFilter, typeFilter],
  );

  if (visibleShare && visibleShare.id !== shareDismissed) {
    return <section className="vault" onPointerDown={() => navigation.update({})} onKeyDown={() => navigation.update({})}>
      <ShareSavePrompt key={visibleShare.id} pending={visibleShare}
        onSaveStart={() => setHeldShare(visibleShare)}
        onDone={() => { setHeldShare(null); setShareDismissed(visibleShare.id); }} />
      <UnlockedFooter onLock={onLock} onSignOut={onSignOut} />
    </section>;
  }

  return (
    <section className="vault" onPointerDown={() => navigation.update({})} onKeyDown={() => navigation.update({})}>
      <Header>
        <SearchBar
          value={query}
          onChange={(value) => {
            setQuery(value);
            setView('vault');
          }}
        />
        <button
          className="toolbar-icon"
          aria-label={t('vault.generatorTab')}
          title={t('vault.generatorTab')}
          onClick={() => setView(view === 'generator' ? 'vault' : 'generator')}
        >
          <PopupIcon name="generator" />
        </button>
        <button
          className="toolbar-icon toolbar-primary"
          aria-label={t('vault.addEntryTab')}
          onClick={() => setView('add-entry')}
        >
          <PopupIcon name="plus" />
        </button>
      </Header>
      {view !== 'capture' && !selected ? <div className="capture-surfaces">
      <LoginCaptureSurface revision={viewRevision} />
      <TotpCaptureSurface revision={viewRevision} />
      <SecretCaptureSurface revision={viewRevision} client={client} onOpenEntry={(id, vaultId) => navigation.update({ selected: { id, vaultId }, view: 'vault' })} />
      </div> : null}
      <h2 className="sr-only">{t('vault.title')}</h2>
      <ScrollableTabs label={t('vault.popupView')} activeKey={view}>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'vault'}
          onClick={() => setView('vault')}
        >
          {t('vault.tab')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'grants'}
          onClick={() => {
            setScope(null);
            setView('grants');
          }}
        >
          {t('workspace.inbox')}
          {pendingGrants.badge ? (
            <span className="pending-count">{pendingGrants.badge}</span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'shares'}
          onClick={() => { setScope(null); setView('shares'); }}
        >
          {t('workspace.shares')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'logs'}
          onClick={() => {
            setScope(null);
            setView('logs');
          }}
        >
          {t('workspace.logs')}
        </button>
        {settings ? <button type="button" role="tab" aria-selected={view === 'settings'} onClick={() => setView('settings')}>{t('common.settings')}</button> : null}
      </ScrollableTabs>

      <div className="vault-content">
        {view === 'capture' && navigation.state.pendingCapture ? <PendingCaptureView onOpenEntry={(id,vaultId) => navigation.update({selected:{id,vaultId},view:'vault',pendingCapture:undefined})} capture={navigation.state.pendingCapture} client={client} onDone={() => navigation.update({view:'vault',pendingCapture:undefined})} /> : view === 'settings' ? <OneClickSiteEntries.Provider value={list.all}>{settings}</OneClickSiteEntries.Provider> : view === 'grants' ? (
          <GrantsPanel
            onShowLogs={showLogs}
            revision={pendingGrants.revision}
            client={workspaceClient}
            vaultClient={client}
            entries={list.all}
            agent={grantAgent}
            onBack={() => { setScope(null); setView(grantAgent ? 'logs' : 'vault'); }}
            entryId={scope?.id}
            vaultId={scope?.vaultId}
          />
        ) : view === 'shares' ? (
          <SharingOverview
            onShowLogs={showLogs}
            scope={scope}
            onBack={() => { setScope(null); setView('vault'); }}
            client={workspaceClient}
            vaultClient={client}
            entries={list.all}
          />
        ) : view === 'logs' ? (
          <AuditPanel
            target={auditTarget}
            client={workspaceClient}
            entries={list.all}
            onBack={() => { setScope(null); setView(auditTarget?.kind === 'share' ? 'shares' : auditTarget ? 'grants' : 'vault'); }}
            onOpenEntry={(entry) => { setAuditTarget(undefined); navigation.update({ view: 'vault', scope: null, selected: entryRef(entry) }); }}
            onOpenAgent={(agent) => { setAuditTarget(undefined); setGrantAgent(agent); navigation.update({ view: 'grants', scope: null }); }}
            onOpenVault={(vaultId) => { setAuditTarget(undefined); setTypeFilter([]); navigation.update({ view: 'vault', scope: null, selected: null, query: '', vaultFilter: [vaultId], scrollTop: 0, visibleCount: 100 }); }}
            entryId={scope?.id}
            vaultId={auditTarget?.vaultId ?? scope?.vaultId}
          />
        ) : view === 'add-entry' ? (
          addType === 'mcp' ? (
            <McpAddForm key={mcpResume?.flowId ?? 'new'} client={workspaceClient} resume={mcpResume} entries={list.all} onBack={() => setView('vault')} onTypeChange={setAddType}
              onSaved={saved => navigation.update({ view: 'vault', query: '', selected: { id: saved.entryId, vaultId: saved.vaultId } })} />
          ) : (
            <AddEntryForm key={addType} client={client} initialType={addType} onSelectMcp={() => { setMcpResume(null); setAddType('mcp'); }} onBack={() => setView('vault')} />
          )
        ) : view === 'generator' ? (
          capture.prompt === null ? (
            <GeneratorPanel client={client} />
          ) : (
            <GeneratorPanel
              client={client}
              capture={{
                site: capture.prompt.site,
                fill: (value) =>
                  promptClient.fillGenerated(capture.prompt!.id, value),
                save: (value) => promptClient.save(capture.prompt!.id, value),
              }}
            />
          )
        ) : (
          <>
            {list.status === 'loading' ? (
              <div className="vault-split" aria-busy="true"><div className="vault-scroll"><LoadingSkeleton /></div><div className="detail-empty"><Spinner /><span>{t('workspace.loading')}</span></div></div>
            ) : list.status === 'error' ? (
              <div className="vault-error-panel" role="alert">
                <p className="vault-error">
                  {t(loadErrorKey(list.errorCode, list.decryptStage))}
                </p>
                <Button variant="subtle" onClick={list.retry}>
                  {t('vault.retry')}
                </Button>
              </div>
            ) : (
              <div className="vault-split" data-selected={current !== null}>
                <div className="vault-scroll" ref={restoreScroll} onScroll={(event) => navigation.update({ scrollTop: event.currentTarget.scrollTop })}>
                  {list.refreshing ? <div className="vault-sync-status" role="status"><Spinner />{t('vault.syncing')}</div> : list.errorCode ? <div className="vault-sync-status" role="alert"><span>{t('vault.syncFailed')}</span><Button onClick={list.retry}>{t('vault.retry')}</Button></div> : null}
                  <details className="vault-filter">
                    <summary aria-label={t('vault.filterLabel')}><span className="vault-filter-identity"><PopupIcon name="vaults" />{vaultFilter === null ? t('vault.filterAll') : t('vault.filterSelected', { count: vaultFilter.length })}</span><PopupIcon name="chevron" /></summary>
                    <div className="vault-filter-options">
                      <label className="vault-filter-all"><input type="checkbox" checked={vaultFilter === null} onChange={() => { setVaultFilter(vaultFilter === null ? [] : null); setSelected(null); }} /><PopupIcon name="check" /><PopupIcon name="vaults" /><span>{t('vault.filterAll')}</span></label>
                      {vaultOptions.map(([id, name]) => <label key={id}><input type="checkbox" checked={vaultFilter === null || vaultFilter.includes(id)} onChange={() => {
                        setVaultFilter(previous => {
                          const ids = previous ?? vaultOptions.map(([vaultId]) => vaultId);
                          return ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id];
                        });
                        setSelected(null);
                      }} /><PopupIcon name="check" /><PopupIcon name="vault" /><span>{name}</span></label>)}
                    </div>
                  </details>
                  <div className="vault-type-filter">
                    <FilterSelect multiple aria-label={t('entry.type')} value={typeFilter} onValueChange={value => { setTypeFilter(value); setSelected(null); navigation.update({ scrollTop: 0, visibleCount: 100 }); }}>
                      <option value="">{t('vault.typeAll')}</option>
                      <option value={String(ENTRY_CREDENTIAL)}>{t('entry.typeCredential')}</option>
                      <option value={String(ENTRY_PASSKEY)}>{t('vault.typePasskeys')}</option>
                      <option value={String(ENTRY_KEY)}>{t('entry.typeKey')}</option>
                      <option value={String(ENTRY_CREDIT_CARD)}>{t('entry.typeCard')}</option>
                      <option value={String(ENTRY_SCRIPT)}>{t('entry.typeScript')}</option>
                    </FilterSelect>
                  </div>
                  <ListSection title="">
                    {results.length === 0 ? (
                      <p className="vault-empty">
                        {searching || vaultFilter !== null || typeFilter.length > 0 ? t('vault.noResults') : t('vault.empty')}
                      </p>
                    ) : (
                      <EntryList
                        client={client}
                        entries={results}
                        priorityEntries={searching ? [] : list.forSite}
                        selectedId={selectedId}
                        onSelect={setSelected}
                        needsReconnect={needsReconnect}
                      />
                    )}
                  </ListSection>
                </div>
                {current?.type === ENTRY_MCP ? (
                  <McpServerDetail
                    key={`${current.vaultId}:${current.id}`}
                    entry={current}
                    entries={list.all}
                    onEditConnection={() => setView('add-entry')}
                    client={workspaceClient}
                    vaultClient={client}
                    onGrants={() => { setScope(current); setView('grants'); }}
                    onLogs={() => { setScope(current); setView('logs'); }}
                    onOpenEntry={setSelected}
                    onBack={() => setSelected(null)}
                  />
                ) : current ? (
                  <EntryDetail
                    key={`${current.vaultId}:${current.id}:${current.updatedAt}`}
                    entry={current}
                    revision={viewRevision}
                    client={client}
                    workspaceClient={workspaceClient}
                    onGrants={() => {
                      setScope(current);
                      setView('grants');
                    }}
                    onShares={() => { setScope(current); setView('shares'); }}
                    onLogs={() => {
                      setScope(current);
                      setView('logs');
                    }}
                    onBack={() => setSelected(null)}
                  />
                ) : (
                  <div className="detail-empty">{t('detail.select')}</div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      <UnlockedFooter
        onLock={onLock}
        onSignOut={onSignOut}
      />
    </section>
  );
}

function loadErrorKey(
  code: ReturnType<typeof useVaultList>['errorCode'],
  stage: ReturnType<typeof useVaultList>['decryptStage'],
):
  | 'vault.loadError'
  | 'vault.loadErrorNetwork'
  | 'vault.loadErrorDecrypt'
  | 'vault.loadErrorVaultProjection'
  | 'vault.loadErrorMemberIndex'
  | 'vault.loadErrorSession' {
  if (code === 'network') return 'vault.loadErrorNetwork';
  if (stage === 'vault-projection') return 'vault.loadErrorVaultProjection';
  if (stage === 'member-index') return 'vault.loadErrorMemberIndex';
  if (code === 'decrypt-failed') return 'vault.loadErrorDecrypt';
  if (code === 'locked' || code === 'not-authenticated')
    return 'vault.loadErrorSession';
  return 'vault.loadError';
}

function ListSection({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="vault-section">
      {title ? <h3 className="vault-section-title">{title}</h3> : null}
      {children}
    </div>
  );
}

export function UnlockedFooter({
  onLock,
  onSignOut,
}: Pick<
  UnlockedScreenProps,
  'onLock' | 'onSignOut'
>): React.JSX.Element {
  const { t } = useI18n();
  const [busy, setBusy] = useState<'lock' | 'signout' | null>(null);
  const version = chrome.runtime.getManifest?.().version;

  async function run(
    kind: 'lock' | 'signout',
    action: () => Promise<void>,
  ): Promise<void> {
    setBusy(kind);
    try {
      await action();
    } catch {
      // The worker owns the source of truth; on failure the phase simply stays
      // "unlocked" and the user can retry. No secret to surface.
      setBusy(null);
    }
  }

  return (
    <div className="vault-footer">
      <div className="vault-footer-info">
      <button type="button" className="link-btn link-btn--palladin" onClick={() => void configuredPanelUrl().then(url => chrome.tabs.create({ url })).catch(() => {})}>
        <PopupIcon name="external" />
        <span>{t('vault.openWebPanel')}</span>
      </button>
      <UpdateNotice fallback={version ? <span className="vault-footer-version"><span aria-hidden="true">|</span> {t('settings.version', { version })}</span> : null} />
      </div>
      <div className="vault-footer-actions">
        <button className="toolbar-icon" aria-label={t('vault.lock')} title={t('vault.lock')} disabled={busy !== null} onClick={() => void run('lock', onLock)}>
          {busy === 'lock' ? <Spinner /> : <PopupIcon name="lock" />}
        </button>
        <button className="toolbar-icon" aria-label={t('vault.signOut')} title={t('vault.signOut')} disabled={busy !== null} onClick={() => void run('signout', onSignOut)}>
          {busy === 'signout' ? <Spinner /> : <PopupIcon name="logout" />}
        </button>
      </div>
    </div>
  );
}
