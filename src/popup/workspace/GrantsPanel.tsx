import { AuditPanel, type AuditTarget } from './AuditPanel';
import { RelativeTime } from '../components/RelativeTime';
import { useWorkspaceListRevision } from './useWorkspaceListRevision';
import { EntryScopeHeader, ScopeHeader } from '../components/EntryScopeHeader';
import { EntryIcon } from '../components/EntryIcon';
import { WarningZone } from '../components/WarningZone';
import { PopupIcon } from '../components/PopupIcon';
import { FilterSelect } from '../components/FilterSelect';
import { RefreshButton } from '../components/RefreshButton';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { WorkspaceError } from './WorkspaceError';
import { useEffect, useRef, useState } from 'react';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { AgentIdentity, OrgGrant } from '../../shared/workspace/contracts';
import type {
  GrantReview,
  SubmissionListItem,
  WorkspaceCommand,
} from '../../shared/workspace/commands';
import { WorkspaceClientError, type WorkspaceClient } from './client';
import { Button } from '../components/Button';
import { ENTRY_PASSKEY, isGenericEntryType, isReleasableEntryType } from '../vault/entry-type';
import { McpGrantScopeForm } from '../mcp/McpGrantScopeForm';
import { useI18n, type TranslationKey } from '../i18n';
import { AgentIcon } from '../components/AgentIcon';
import { SubmissionDetail } from './SubmissionDetail';
import type { VaultClient } from '../vault/client';
import { PinnedActions } from '../components/PinnedActions';

const MCP_ACCESS = 'mcpAccess';
type Approval = Extract<WorkspaceCommand, { type: 'workspace/approve-grant' }>;
const states: Record<string, TranslationKey> = {
  pending: 'grant.pending',
  active: 'grant.active',
  denied: 'grant.denied',
  revoked: 'grant.revoked',
  expired: 'grant.expired',
  consumed: 'grant.consumed',
  superseded: 'grant.superseded',
};
const shortId = (value: string) => `${value.slice(0, 8)}…${value.slice(-6)}`;
// Grant method bits in display order, from the Palladin extension to Direct (get).
const CHANNELS = [4, 2, 8, 16, 1] as const;
type Channel = (typeof CHANNELS)[number];
const CHANNEL_LABELS: Record<Channel, TranslationKey> = {
  4: 'grant.inject',
  2: 'grant.exec',
  8: 'grant.hermes',
  16: 'grant.playwright',
  1: 'grant.get',
};

export function GrantsPanel({
  client,
  revision,
  entries,
  entryId,
  vaultId,
  agent,
  vaultClient,
  onBack, onShowLogs,
}: {
  vaultClient?: VaultClient | undefined;
  agent?: AgentIdentity | null | undefined;
  onShowLogs?: ((target: AuditTarget) => void) | undefined;
  client: WorkspaceClient;
  revision: number;
  entries: readonly EntryMetadata[];
  entryId?: string | undefined;
  vaultId?: string | undefined;
  onBack?: (() => void) | undefined;
}): React.JSX.Element {
  const { t } = useI18n();
  const agentId = agent?.agentId;
  const listRevision = useWorkspaceListRevision(client, 'workspace/grants');
  const [items, setItems] = useState<OrgGrant[]>([]);
  const [status, setStatus] = useState<string[]>([]);
  const [cursor, setCursor] = useState<Record<string, string> | null>(null);
  const [selected, setSelectedGrant] = useState<OrgGrant | null>(null);
  const [submissions, setSubmissions] = useState<SubmissionListItem[]>([]);
  const [selectedSubmission, setSelectedSubmission] = useState<SubmissionListItem | null>(null);
  const showSubmissions = !entryId && !agentId;
  const [agents, setAgents] = useState<ReadonlyMap<string, AgentIdentity>>(new Map());
  function setSelected(grant: OrgGrant | null) {
    setSelectedGrant(grant);
    if (grant) setSelectedSubmission(null);
  }
  const submissionRun = useRef(0);
  async function loadSubmissions() {
    const run = ++submissionRun.current;
    if (!showSubmissions) { setSubmissions([]); return; }
    // A member without submission review permission simply sees no submissions.
    const pages = await Promise.all((['pending', 'trashed'] as const).map(state =>
      client.send({ type: 'workspace/submissions', state }).catch(() => ({ items: [] as SubmissionListItem[] }))));
    const loaded = pages.flatMap(page => page.items);
    if (!mounted.current || run !== submissionRun.current) return;
    setSubmissions(loaded);
    setSelectedSubmission(current => current && (loaded.find(item => item.submissionId === current.submissionId) ?? null));
    // Submission rows carry only the Agent ID and name; icons come from the Agent directory.
    if (!loaded.length) return;
    const directory = await client.agents(loaded.map(item => item.agentId)).catch(() => [] as AgentIdentity[]);
    if (mounted.current && run === submissionRun.current) setAgents(new Map(directory.map(agent => [agent.agentId, agent])));
  }
  const [accessReason, setAccessReason] = useState<string | null>(null);
  const [reasonFailure, setReasonFailure] = useState<string | null>(null);
  const [reasonLoading, setReasonLoading] = useState(false);
  const reasonRun = useRef(0);
  const [review, setReview] = useState<GrantReview | null>(null);
  const [actionBusy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const busy = actionBusy || loading;
  const [error, setError] = useState<unknown>(null);
  const [policy, setPolicy] = useState<'time' | 'uses' | 'lifetime'>('time');
  const [duration, setDuration] = useState('15');
  const [customDate, setCustomDate] = useState('');
  const [uses, setUses] = useState(1);
  const [methods, setMethods] = useState(0);
  const [fields, setFields] = useState<string[]>([]);
  const [allFields, setAllFields] = useState(true);
  const [reason, setReason] = useState('');
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      generation.current++;
    };
  }, []);
  async function load(next?: Record<string, string>, quiet = false) {
    const run = ++generation.current;
    if (!quiet) setLoading(true);
    setError(false);
    try {
      const keys = next ? Object.keys(next) : status.length ? status : [''];
      const pages = await Promise.all(keys.map(async key => ({ key, page: await client.send({
        type: 'workspace/grants',
        ...(key ? { status: key } : {}),
        ...(agentId ? { agentId } : {}),
        ...(entryId ? { entryId } : {}),
        ...(vaultId ? { vaultId } : {}),
        ...(next?.[key] ? { cursor: next[key] } : {}),
      }) })));
      const page = { items: pages.flatMap(result => result.page.items).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id)) };
      const nextCursors = Object.fromEntries(pages.flatMap(result => result.page.nextCursor ? [[result.key, result.page.nextCursor]] : []));

      if (!mounted.current || run !== generation.current) return;
      setItems(previous => (next
        ? [...previous, ...page.items.filter(item => !previous.some(row => row.id === item.id))]
        : page.items).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id)));
      setCursor(Object.keys(nextCursors).length ? nextCursors : null);
    } catch (error) {
      if (mounted.current && run === generation.current) setError(error);
    } finally {
      if (mounted.current && run === generation.current)
        setLoading(false);
    }
  }
  useEffect(() => {
    setItems([]);
    setCursor(null);
    setLoading(true);
    setSelected(null);
    setReview(null);
    return () => {
      generation.current++;
    };
  }, [client, status, agentId, entryId, vaultId]);
  useEffect(() => {
    void load(undefined, items.length > 0);
    void loadSubmissions();
  }, [client, status, agentId, entryId, vaultId, revision, listRevision]);
  const visibleSubmissions = submissions.filter(item => !status.length
    || status.includes(item.state === 'trashed' ? 'denied' : 'pending'));
  const requestedEntry = (grant: OrgGrant) => entries.find(entry =>
    entry.id === (grant.entryId ?? grant.scriptEntryId) && entry.vaultId === grant.vaultId);
  async function select(grant: OrgGrant) {
    setSelected(grant);
    setReview(null);
    setError(false);
    setReason('');
    setAccessReason(null);
    setReasonFailure(null);
    const run = ++reasonRun.current;
    setReasonLoading(Boolean(grant.encryptedReason));
    if (grant.encryptedReason) void client.send({ type: 'workspace/grant-reason', vaultId: grant.vaultId, grantId: grant.id })
      .then(data => { if (mounted.current && run === reasonRun.current) setAccessReason(data.reason); })
      .catch(error => { if (mounted.current && run === reasonRun.current) setReasonFailure(error instanceof WorkspaceClientError ? error.code : 'worker'); })
      .finally(() => { if (mounted.current && run === reasonRun.current) setReasonLoading(false); });
    const requested = requestedEntry(grant);
    if (grant.status !== 'pending' || (requested && !isReleasableEntryType(requested.type))) return;
    setBusy(true);
    try {
      const data = await client.send({
        type: 'workspace/review-grant',
        vaultId: grant.vaultId,
        grantId: grant.id,
      });
      if (!mounted.current || run !== reasonRun.current) return;
      setReview(data);
      setMethods(data.methods);
      setFields(data.fields.map((field) => field.id));
      setAllFields(true);
    } catch (error) {
      if (mounted.current) setError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function decide(action: 'approve' | 'deny' | 'revoke') {
    if (!selected || busy) return;
    setBusy(true);
    setError(false);
    try {
      if (action === 'approve') {
        if (!review) return;
        const selectedPolicy: Approval['policy'] =
          policy === 'uses'
            ? { kind: 'uses', queryLimit: uses }
            : policy === 'lifetime'
              ? { kind: 'lifetime' }
              : {
                  kind: 'time',
                  expiresAt:
                    duration === 'custom'
                      ? new Date(customDate).toISOString()
                      : new Date(
                          Date.now() + Number(duration) * 60_000,
                        ).toISOString(),
                };
        await client.send({
          type: 'workspace/approve-grant',
          vaultId: selected.vaultId,
          grantId: selected.id,
          entryId: review.entryId,
          revision: review.revision,
          methods,
          fields: allFields ? review.fields.map((field) => field.id) : fields,
          selection: allFields ? 'all' : 'selected',
          policy: selectedPolicy,
        });
      } else
        await client.send(
          action === 'deny'
            ? {
                type: 'workspace/deny',
                vaultId: selected.vaultId,
                grantId: selected.id,
                reason: reason.trim(),
              }
            : {
                type: 'workspace/revoke-grant',
                vaultId: selected.vaultId,
                grantId: selected.id,
                ...(selected.type === MCP_ACCESS && selected.entryId ? { mcpEntryId: selected.entryId } : {}),
              },
        );
      if (!mounted.current) return;
      setSelected(null);
      setReview(null);
      await load();
    } catch (error) {
      if (mounted.current) {
        setError(error);
        if (action === 'approve') setReview(null);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const entry = selected ? requestedEntry(selected) : null;
  // Agent access to a passkey is not available yet: such a request can only be denied.
  const denyOnly = entry?.type === ENTRY_PASSKEY;
  const selectedVaultName = entry?.vaultName ?? entries.find(item => item.vaultId === selected?.vaultId)?.vaultName ?? selected?.vaultName;
  return (
    <section
      className="workspace-panel grants-panel"
      aria-label={t(entryId ? 'workspace.grants' : 'workspace.inbox')}
    >
      {error ? <WorkspaceError error={error} /> : null}
      <div className="grants-layout">
        <div className="grant-sidebar">
          <div className="grant-list-controls">
            {entryId ? <EntryScopeHeader entry={entries.find(entry => entry.id === entryId && entry.vaultId === vaultId)} onBack={onBack} /> : agent ? (
              <ScopeHeader name={agent.name ?? t('grant.agent')} onBack={onBack}
                icon={<AgentIcon iconKey={agent.iconKey} iconColor={agent.iconColor} name={agent.name} agentId={agent.agentId} />} />
            ) : (<FilterSelect multiple aria-label={t('grant.filter')} value={status} disabled={actionBusy}
              onValueChange={setStatus}>
              <option value="">{t('grant.all')}</option>
              {Object.entries(states).map(([value, key]) => <option key={value} value={value}>{t(key)}</option>)}
            </FilterSelect>)}
            <RefreshButton busy={busy} onClick={() => { client.invalidate?.(['workspace/grants'], false); void load(); void loadSubmissions(); }} />
          </div>
          <div className="grant-list">
          {visibleSubmissions.map((submission) => {
            const target = entries.find(entry => entry.id === submission.target.entryId && entry.vaultId === submission.target.vaultId);
            const resource = target?.name ?? t('submission.newEntry');
            return (
              <button
                key={submission.submissionId}
                disabled={busy}
                className="grant-row"
                aria-pressed={selectedSubmission?.submissionId === submission.submissionId}
                onClick={() => { setSelectedGrant(null); setSelectedSubmission(submission); }}
              >
                <AgentIcon name={submission.agentName} agentId={submission.agentId}
                  iconKey={agents.get(submission.agentId)?.iconKey} iconColor={agents.get(submission.agentId)?.iconColor} />
                <span className="grant-row-content">
                  <strong title={submission.agentName}>{submission.agentName}</strong>
                  <span className="grant-list-resource">
                    <small title={resource}>{resource}</small>
                    <span className="grant-status" data-status={submission.state === 'trashed' ? 'denied' : 'pending'}
                      data-pending={submission.state !== 'trashed'}>
                      {t(submission.state === 'trashed' ? 'submission.denied' : 'grant.pending')}
                    </span>
                  </span>
                </span>
              </button>
            );
          })}
          {items.map((grant) => (
            <button
              key={grant.id}
              disabled={busy}
              className="grant-row"
              aria-pressed={selected?.id === grant.id}
              onClick={() => void select(grant)}
            >
              <AgentIcon iconKey={grant.agentIconKey} iconColor={grant.agentIconColor} name={grant.agentName} agentId={grant.agentId} />
              <span className="grant-row-content">
                <strong title={grant.agentName ?? (grant.agentId ? shortId(grant.agentId) : t('grant.agent'))}>{grant.agentName ?? (grant.agentId ? shortId(grant.agentId) : t('grant.agent'))}</strong>
                <span className="grant-list-resource">
                  <small title={entries.find(entry => entry.id === (grant.entryId ?? grant.scriptEntryId) && entry.vaultId === grant.vaultId)?.name ?? t('grant.entry')}>{entries.find(entry => entry.id === (grant.entryId ?? grant.scriptEntryId) && entry.vaultId === grant.vaultId)?.name ?? t('grant.entry')}</small>
                  <span className="grant-status" data-status={grant.status} data-pending={grant.status === 'pending'}>{states[grant.status] ? t(states[grant.status]!) : grant.status}</span>
                </span>
              </span>
            </button>
          ))}
          {busy && !items.length && !visibleSubmissions.length ? <LoadingSkeleton /> : !error && !items.length && !visibleSubmissions.length ? <p className="workspace-empty">{t('grant.empty')}</p> : null}
          {cursor ? (
            <Button
              variant="subtle"
              disabled={busy}
              onClick={() => void load(cursor)}
            >
              {t('workspace.more')}
            </Button>
          ) : null}
        </div>
        </div>
        {selectedSubmission ? (
          <SubmissionDetail key={`${selectedSubmission.submissionId}:${selectedSubmission.state}`} client={client} vaultClient={vaultClient}
            item={selectedSubmission} entries={entries}
            agent={agents.get(selectedSubmission.agentId)}
            onDecided={() => { setSelectedSubmission(null); void loadSubmissions(); }} />
        ) : selected ? (
          <div className="entry-detail grant-detail pinned-detail">
            <div className="grant-information">
            <div className="grant-summary-card"><div className="grant-identities">
<div className="grant-identity-column"><h4>{t('grant.agent')}</h4>            <div className="grant-agent-line"><AgentIcon iconKey={selected.agentIconKey} iconColor={selected.agentIconColor} name={selected.agentName} agentId={selected.agentId} /><span className="grant-agent-identity"><strong title={selected.agentName ?? t('grant.agent')}>{selected.agentName ?? t('grant.agent')}</strong>
              <span className="grant-status" data-status={selected.status} data-pending={selected.status === 'pending'}>{states[selected.status] ? t(states[selected.status]!) : selected.status}</span></span>
            </div>
</div>
<div className="grant-identity-column"><h4>{t('grant.resource')}</h4>            <div className="detail-heading grant-detail-heading">
              {entry ? <EntryIcon name={entry.name} type={entry.type} {...(entry.icon ? { icon: entry.icon } : {})} {...(entry.color ? { color: entry.color } : {})} /> : <span className="grant-avatar"><PopupIcon name={selected.type === 'full' ? 'vault' : 'key'} /></span>}
              <div className="detail-identity"><h2 title={entry?.name ?? selected.entryLabel ?? (selected.type === 'full' ? t('grant.wholeVault') : t('grant.entry'))}>{entry?.name ?? selected.entryLabel ?? (selected.type === 'full' ? t('grant.wholeVault') : t('grant.entry'))}</h2>
                <p title={selectedVaultName ?? shortId(selected.vaultId)}><PopupIcon name="vault" />{selectedVaultName ?? shortId(selected.vaultId)}</p>
              </div>
            </div>
</div></div>
            {selected.encryptedReason ? (
              <section className="grant-purpose" aria-label={t('grant.encryptedReason')}>
                <h4>{t('grant.encryptedReason')}</h4>
                <p title={accessReason ?? review?.reason ?? undefined} tabIndex={0}>{accessReason ?? review?.reason ?? t(reasonLoading ? 'workspace.loading' : 'grant.reasonUnavailable')}{!accessReason && !review?.reason && !reasonLoading && reasonFailure ? ` [${reasonFailure}]` : ''}</p>
              </section>
            ) : null}
            </div>
            {selected.type === MCP_ACCESS && selected.status === 'active' && selected.canRevoke && selected.entryId ? (
              <McpGrantScopeForm key={selected.id} client={client} vaultId={selected.vaultId} entryId={selected.entryId} grantId={selected.id}
                onChanged={() => client.invalidate?.(['workspace/grants', 'workspace/audit'], false)} />
            ) : null}
            {selected.status === 'pending' ? (
              <form
                id={`grant-approval-${selected.id}`}
                className="workspace-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void decide('approve');
                }}
              >
                {review ? (
                  <>
                    <fieldset disabled={busy}>
                      <div className="grant-control-section">
                      <label>
                        {t('grant.limit')}
                        <FilterSelect
                          aria-label={t('grant.limit')}
                          value={policy}
                          disabled={busy}
                          onValueChange={value => setPolicy(value as typeof policy)}
                        >
                          <option value="time">{t('grant.time')}</option>
                          <option value="uses">{t('grant.uses')}</option>
                          <option value="lifetime">
                            {t('grant.lifetime')}
                          </option>
                        </FilterSelect>
                      </label>
                      {policy === 'time' ? (
                        <>
                          <div className="grant-duration" role="group" aria-label={t('grant.duration')}>
                            <span className="field-label">{t('grant.duration')}</span>
                            <div className="grant-duration-grid">
                              {[5, 15, 30, 60, 120, 360, 720, 1440].map(value => (
                                <button type="button" key={value} aria-pressed={duration === String(value)} onClick={() => setDuration(String(value))}>
                                  {t(value < 60 ? 'grant.minutes' : 'grant.hours', { count: value < 60 ? value : value / 60 })}
                                </button>
                              ))}
                            </div>
                            <button type="button" className="grant-custom-duration" aria-pressed={duration === 'custom'} onClick={() => setDuration('custom')}>{t('grant.custom')}</button>
                          </div>
                          {duration === 'custom' ? (
                            <input
                              aria-label={t('grant.custom')}
                              required
                              type="datetime-local"
                              value={customDate}
                              onChange={(event) =>
                                setCustomDate(event.target.value)
                              }
                            />
                          ) : null}
                        </>
                      ) : policy === 'uses' ? (
                        <label>
                          {t('grant.uses')}
                          <input
                            type="number"
                            required
                            min={1}
                            max={2147483647}
                            value={uses}
                            onChange={(event) =>
                              setUses(Number(event.target.value))
                            }
                          />
                        </label>
                      ) : (
                        <p>{t('grant.lifetimeWarning')}</p>
                      )}
                      </div>
                      <div className="grant-control-section">
                      <p className="field-label grant-methods-label">
                        {t('grant.methods')}
                        <span className="grant-methods-hint" tabIndex={0} title={t('grant.methodsHint')} aria-label={t('grant.methodsHint')}>
                          <PopupIcon name="info" />
                        </span>
                      </p>
                      {/* "All" = every requested channel, stored as that explicit mask. */}
                      <label className="workspace-check">
                        <input
                          type="checkbox"
                          checked={(methods & review.methods) === review.methods}
                          onChange={(event) =>
                            setMethods(event.target.checked ? review.methods : 0)
                          }
                        />
                        {t('grant.allChannels')}
                      </label>
                      {CHANNELS
                        .filter((bit) => review.methods & bit)
                        .map((bit) => (
                          <label key={bit} className="workspace-check">
                            <input
                              type="checkbox"
                              checked={!!(methods & bit)}
                              onChange={(event) =>
                                setMethods((mask) =>
                                  event.target.checked
                                    ? mask | bit
                                    : mask & ~bit,
                                )
                              }
                            />
                            {t(CHANNEL_LABELS[bit])}
                            {bit === 1 ? <span className="grant-direct-warning"><PopupIcon name="warning" /></span> : null}
                          </label>
                        ))}
                      {CHANNELS.some(bit => !(review.methods & bit)) ? (
                        <details className="grant-other-methods">
                          <summary>{t('grant.otherMethods')}<PopupIcon name="chevron" /></summary>
                          <div className="grant-other-method-options">
                            {CHANNELS.filter(bit => !(review.methods & bit)).map(bit => (
                              <label key={bit} className="workspace-check">
                                <input type="checkbox" checked={false} disabled />
                                {t(CHANNEL_LABELS[bit])}
                                {bit === 1 ? <span className="grant-direct-warning"><PopupIcon name="warning" /></span> : null}
                              </label>
                            ))}
                          </div>
                        </details>
                      ) : null}
                      {methods & 1 ? (
                        <WarningZone title={t('grant.getWarningTitle')}>{t('grant.getWarning')}</WarningZone>
                      ) : null}
                      </div>
                      {review.grant.type === 'granular' ? (
                        <div className="grant-control-section">
                          <p className="field-label">{t('grant.fieldsLabel')}</p>
                          <label className="workspace-check">
                            <input
                              type="checkbox"
                              checked={allFields}
                              onChange={(event) =>
                                setAllFields(event.target.checked)
                              }
                            />
                            {t('grant.allFields')}
                          </label>
                          {!allFields
                            ? review.fields.map((field) => (
                                <label
                                  className="workspace-check"
                                  key={field.id}
                                >
                                  <input
                                    type="checkbox"
                                    checked={fields.includes(field.id)}
                                    onChange={(event) =>
                                      setFields((previous) =>
                                        event.target.checked
                                          ? [...previous, field.id]
                                          : previous.filter(
                                              (id) => id !== field.id,
                                            ),
                                      )
                                    }
                                  />
                                  {field.label}
                                </label>
                              ))
                            : null}
                        </div>
                      ) : null}
                    </fieldset>
                  </>
                ) : entry && !isGenericEntryType(entry.type) ? (
                  <p className="grant-reason">{t('entry.unsupportedUpdate')}</p>
                ) : denyOnly ? null : (
                  <Button
                    variant="subtle"
                    disabled={busy}
                    onClick={() => void select(selected)}
                  >
                    <PopupIcon name="refresh" />{t('grant.review')}
                  </Button>
                )}
                <label className="grant-denial-reason">
                  {t('grant.denyReason')}
                  <input
                    maxLength={500}
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                  />
                </label>

              </form>
            ) : null}
            <dl className="grant-metadata">
              {selected.agentKeyProtection ? <div className="detail-field"><dt>{t('grant.keyProtection')}</dt><dd><span title={t(`grant.keyProtection.${selected.agentKeyProtection}Hint`)} tabIndex={0}>{t(`grant.keyProtection.${selected.agentKeyProtection}`)}</span></dd></div> : null}
              <div className="detail-field"><dt>{t('grant.expiresAt')}</dt><dd>{selected.expiresAt ? <RelativeTime value={selected.expiresAt} /> : t(selected.status === 'pending' ? 'grant.expiryOnApproval' : 'grant.noExpiry')}</dd></div>
              <div className="detail-field"><dt>{t('grant.requestedAt')}</dt><dd><RelativeTime value={selected.createdAt} /></dd></div>
              {selected.createdBy ? <>
                <div className="detail-field"><dt>{t('grant.grantedBy')}</dt><dd>{selected.createdByName ?? shortId(selected.createdBy)}</dd></div>
                <div className="detail-field"><dt>{t('grant.grantedAt')}</dt><dd>{selected.grantedAt ? <RelativeTime value={selected.grantedAt} /> : t('grant.dateUnavailable')}</dd></div>
              </> : null}
            </dl></div>
            {onShowLogs ? <AuditPanel client={client} entries={entries} vaultId={selected.vaultId} entryId={selected.entryId ?? undefined}
              target={{ kind: 'grant', id: selected.id, vaultId: selected.vaultId, entryId: selected.entryId ?? undefined }} preview
              onViewAll={() => onShowLogs?.({ kind: 'grant', id: selected.id, vaultId: selected.vaultId, entryId: selected.entryId ?? undefined })} /> : null}
            {selected.status === 'pending' ? (
              <PinnedActions single={denyOnly}>
                <Button type="button" variant="danger" disabled={busy} onClick={() => void decide('deny')}>
                  {t('grant.deny')}
                </Button>
                {denyOnly ? null : <Button
                  type="submit"
                  form={`grant-approval-${selected.id}`}
                  variant="positive"
                  loading={busy}
                  disabled={!review || !methods || (review.grant.type === 'granular' && !allFields && !fields.length)}
                >
                  {t('grant.approve')}
                </Button>}
              </PinnedActions>
            ) : selected.canRevoke ? (
              <PinnedActions single>
                <Button variant="danger" loading={busy} onClick={() => void decide('revoke')}>
                  {t('grant.revoke')}
                </Button>
              </PinnedActions>
            ) : null}
          </div>
        ) : (
          <div className="detail-empty">{t('grant.select')}</div>
        )}
      </div>
    </section>
  );
}
