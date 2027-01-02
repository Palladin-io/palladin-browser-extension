import { AuditPanel, type AuditTarget } from './AuditPanel';
import { RelativeTime } from '../components/RelativeTime';
import { useWorkspaceListRevision } from './useWorkspaceListRevision';
import { EntryScopeHeader, ScopeHeader } from '../components/EntryScopeHeader';
import { EntryIcon } from '../components/EntryIcon';
import { WarningZone } from '../components/WarningZone';
import { GrantMethodsSelect } from './GrantMethodsSelect';
import { GRANT_CREDENTIAL_DELIVERY_METHODS } from '@palladin/crypto';
import { BROWSER_CHANNELS } from '../../shared/workspace/grant-methods';
import { PopupIcon } from '../components/PopupIcon';
import { FilterSelect } from '../components/FilterSelect';
import { RefreshButton } from '../components/RefreshButton';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { WorkspaceError } from './WorkspaceError';
import { useEffect, useRef, useState } from 'react';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import type { AgentIdentity, MemberIdentity, OrgGrant } from '../../shared/workspace/contracts';
import type {
  GrantReview,
  SubmissionListItem,
  WorkspaceCommand,
} from '../../shared/workspace/commands';
import { WorkspaceClientError, type WorkspaceClient } from './client';
import { Button } from '../components/Button';
import { isGenericEntryType, isGrantableEntryType } from '../vault/entry-type';
import { McpGrantScopeForm } from '../mcp/McpGrantScopeForm';
import { useI18n, type TranslationKey } from '../i18n';
import { AgentIcon } from '../components/AgentIcon';
import { SubmissionDetail, submissionEntry } from './SubmissionDetail';
import { NameLink } from '../components/NameLink';
import type { VaultClient } from '../vault/client';
import { PinnedActions } from '../components/PinnedActions';

const MCP_ACCESS = 'mcpAccess';
type Approval = Extract<WorkspaceCommand, { type: 'workspace/approve-grant' }>;
const NO_STATUS_FILTER: string[] = [];
// Submissions share the grant status filter and its colors.
const submissionStatus = (state: string): string => ({ approved: 'active', trashed: 'denied' })[state] ?? 'pending';
const states: Record<string, TranslationKey> = {
  pending: 'grant.pending',
  active: 'grant.active',
  denied: 'grant.denied',
  revoked: 'grant.revoked',
  expired: 'grant.expired',
  consumed: 'grant.consumed',
  superseded: 'grant.superseded',
};
// A Script request is approved only as requested; other requests may be widened to any channel the Entry can take.
const approvableMethods = (review: GrantReview): number =>
  review.grant.type === 'scriptExecution'
    ? review.methods
    : review.browserChannels
      ? GRANT_CREDENTIAL_DELIVERY_METHODS
      : GRANT_CREDENTIAL_DELIVERY_METHODS & ~BROWSER_CHANNELS;

export function GrantsPanel({
  client,
  revision,
  entries,
  entryId,
  vaultId,
  agent,
  vaultClient,
  onBack, onShowLogs, onOpenAgent, onOpenEntry,
}: {
  vaultClient?: VaultClient | undefined;
  agent?: AgentIdentity | null | undefined;
  onShowLogs?: ((target: AuditTarget) => void) | undefined;
  onOpenAgent?: ((agent: AgentIdentity) => void) | undefined;
  onOpenEntry?: ((entry: EntryMetadata) => void) | undefined;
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
  const [statusFilter, setStatus] = useState<string[]>([]);
  // An Agent or Entry scope shows no filter, so the Inbox filter waits there for the return.
  const status = agentId || entryId ? NO_STATUS_FILTER : statusFilter;
  const [cursor, setCursor] = useState<Record<string, string> | null>(null);
  const [selected, setSelectedGrant] = useState<OrgGrant | null>(null);
  const [submissions, setSubmissions] = useState<SubmissionListItem[]>([]);
  const [selectedSubmission, setSelectedSubmission] = useState<SubmissionListItem | null>(null);
  const showSubmissions = !entryId && !agentId;
  const [agents, setAgents] = useState<ReadonlyMap<string, AgentIdentity>>(new Map());
  const [members, setMembers] = useState<MemberIdentity[]>([]);
  function setSelected(grant: OrgGrant | null) {
    setSelectedGrant(grant);
    if (grant) setSelectedSubmission(null);
  }
  const submissionRun = useRef(0);
  async function loadSubmissions() {
    const run = ++submissionRun.current;
    if (!showSubmissions) { setSubmissions([]); return; }
    // A state this member may not review, or the backend does not serve yet, simply shows no submissions.
    const pages = await Promise.all((['pending', 'approved', 'trashed'] as const).map(state =>
      client.send({ type: 'workspace/submissions', state }).catch(() => ({ items: [] as SubmissionListItem[] }))));
    const loaded = pages.flatMap(page => page.items);
    if (!mounted.current || run !== submissionRun.current) return;
    setSubmissions(loaded);
    setSelectedSubmission(current => current && (loaded.find(item => item.submissionId === current.submissionId) ?? null));
  }
  // Rows carry only names; icons and the link target come from the Agent directory, deciders from the member directory.
  useEffect(() => {
    let active = true;
    const agentIds = [...submissions, ...items].flatMap(item => item.agentId ?? []);
    const deciderIds = submissions.flatMap(item => item.decidedBy ?? []);
    if (agentIds.length) void client.agents(agentIds)
      .then(found => { if (active) setAgents(new Map(found.map(agent => [agent.agentId, agent]))); }).catch(() => undefined);
    if (deciderIds.length) void client.members(deciderIds)
      .then(found => { if (active) setMembers(found); }).catch(() => undefined);
    return () => { active = false; };
  }, [client, submissions, items]);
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
    setSelectedSubmission(null);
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
    || status.includes(submissionStatus(item.state)));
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
    if (grant.status !== 'pending' || (requested && !isGrantableEntryType(requested.type))) return;
    setBusy(true);
    try {
      const data = await client.send({
        type: 'workspace/review-grant',
        vaultId: grant.vaultId,
        grantId: grant.id,
      });
      if (!mounted.current || run !== reasonRun.current) return;
      setReview(data);
      setMethods(data.methods & approvableMethods(data));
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
          // Agents always receive every grantable field (product decision).
          fields: review.fields.map((field) => field.id),
          selection: 'all',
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
  const denyOnly = !!entry && isGenericEntryType(entry.type) && !isGrantableEntryType(entry.type);
  const selectedAgent = selected?.agentId ? agents.get(selected.agentId) : undefined;
  const selectedAgentName = selected?.agentName ?? t('audit.unknownAgent');
  const selectedResource = entry?.name ?? selected?.entryLabel ?? t(selected?.type === 'full' ? 'grant.wholeVault' : 'grant.entry');
  const selectedVaultName = entry?.vaultName ?? entries.find(item => item.vaultId === selected?.vaultId)?.vaultName ?? selected?.vaultName;
  const submissionRow = (submission: SubmissionListItem) => {
    const resource = submissionEntry(submission, entries)?.name ?? (submission.state === 'approved' ? '—' : t('submission.newEntry'));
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
            <span className="grant-status" data-status={submissionStatus(submission.state)}
              data-pending={submission.state === 'pending'}>
              {t(submission.state === 'trashed' ? 'submission.denied' : submission.state === 'approved' ? 'submission.approved' : 'grant.pending')}
            </span>
          </span>
        </span>
      </button>
    );
  };
  const grantRow = (grant: OrgGrant) => (
    <button
      key={grant.id}
      disabled={busy}
      className="grant-row"
      aria-pressed={selected?.id === grant.id}
      onClick={() => void select(grant)}
    >
      <AgentIcon iconKey={grant.agentIconKey} iconColor={grant.agentIconColor} name={grant.agentName} agentId={grant.agentId} />
      <span className="grant-row-content">
        <strong title={grant.agentName ?? t('audit.unknownAgent')}>{grant.agentName ?? t('audit.unknownAgent')}</strong>
        <span className="grant-list-resource">
          <small title={entries.find(entry => entry.id === (grant.entryId ?? grant.scriptEntryId) && entry.vaultId === grant.vaultId)?.name ?? t('grant.entry')}>{entries.find(entry => entry.id === (grant.entryId ?? grant.scriptEntryId) && entry.vaultId === grant.vaultId)?.name ?? t('grant.entry')}</small>
          <span className="grant-status" data-status={grant.status} data-pending={grant.status === 'pending'}>{states[grant.status] ? t(states[grant.status]!) : grant.status}</span>
        </span>
      </span>
    </button>
  );
  // Pending submissions stay on top; decided ones join the grants, newest first.
  const history = [
    ...visibleSubmissions.filter(item => item.state !== 'pending').map(item => ({ at: item.decidedAt ?? item.createdAt, row: () => submissionRow(item) })),
    ...items.map(item => ({ at: item.createdAt, row: () => grantRow(item) })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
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
          {visibleSubmissions.filter(item => item.state === 'pending').map(submissionRow)}
          {history.map(({ row }) => row())}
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
            agent={agents.get(selectedSubmission.agentId)} onOpenAgent={onOpenAgent} onOpenEntry={onOpenEntry}
            decidedByName={members.find(member => member.userId === selectedSubmission.decidedBy)?.displayName}
            onDecided={() => { setSelectedSubmission(null); void loadSubmissions(); }} />
        ) : selected ? (
          <div className="entry-detail grant-detail pinned-detail">
            <div className="grant-information">
            <div className="grant-summary-card"><div className="grant-identities">
<div className="grant-identity-column"><h4>{t('grant.agent')}</h4>            <div className="grant-agent-line"><AgentIcon iconKey={selected.agentIconKey} iconColor={selected.agentIconColor} name={selected.agentName} agentId={selected.agentId} /><span className="grant-agent-identity"><strong title={selectedAgentName}><NameLink name={selectedAgentName} onOpen={selectedAgent && !agent && onOpenAgent ? () => onOpenAgent(selectedAgent) : undefined} /></strong>
              <span className="grant-status" data-status={selected.status} data-pending={selected.status === 'pending'}>{states[selected.status] ? t(states[selected.status]!) : selected.status}</span></span>
            </div>
</div>
<div className="grant-identity-column"><h4>{t('grant.resource')}</h4>            <div className="detail-heading grant-detail-heading">
              {entry ? <EntryIcon name={entry.name} type={entry.type} {...(entry.icon ? { icon: entry.icon } : {})} {...(entry.color ? { color: entry.color } : {})} /> : <span className="grant-avatar"><PopupIcon name={selected.type === 'full' ? 'vault' : 'key'} /></span>}
              <div className="detail-identity"><h2 title={selectedResource}><NameLink name={selectedResource} onOpen={entry && onOpenEntry ? () => onOpenEntry(entry) : undefined} /></h2>
                {selectedVaultName ? <p title={selectedVaultName}><PopupIcon name="vault" />{selectedVaultName}</p> : null}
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
                      <GrantMethodsSelect requested={review.methods} allowed={approvableMethods(review)} value={methods} disabled={busy} onChange={setMethods} />
                      {methods & 1 ? (
                        <WarningZone title={t('grant.getWarningTitle')}>{t('grant.getWarning')}</WarningZone>
                      ) : null}
                      </div>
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
              <div className="detail-field"><dt>{t('grant.expiresAt')}</dt><dd>{selected.expiresAt ? <RelativeTime value={selected.expiresAt} /> : t(selected.status === 'pending' ? 'grant.expiryOnApproval' : 'grant.noExpiry')}</dd></div>
              <div className="detail-field"><dt>{t('grant.requestedAt')}</dt><dd><RelativeTime value={selected.createdAt} /></dd></div>
              {selected.createdBy ? <>
                <div className="detail-field"><dt>{t('grant.grantedBy')}</dt><dd>{selected.createdByName ?? t('audit.unknownUser')}</dd></div>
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
                  disabled={!review || !methods}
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
