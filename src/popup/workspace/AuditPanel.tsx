import { RelativeTime } from '../components/RelativeTime';
import { useWorkspaceListRevision } from './useWorkspaceListRevision';
import { EntryScopeHeader } from '../components/EntryScopeHeader';
import { FilterSelect } from '../components/FilterSelect';
import { RefreshButton } from '../components/RefreshButton';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { WorkspaceError } from './WorkspaceError';
import { useEffect, useRef, useState } from 'react';
import type {
  AgentIdentity,
  AuditLogItem,
  MemberIdentity,
} from '../../shared/workspace/contracts';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import { useI18n, type TranslationKey } from '../i18n';
import { Button } from '../components/Button';
import { PopupIcon, type PopupIconName } from '../components/PopupIcon';
import { DetailsZone, type DetailField } from '../components/DetailsZone';
import { AgentIcon } from '../components/AgentIcon';
import { EntryIcon } from '../components/EntryIcon';
import { SearchBar } from '../components/SearchBar';
import { ChipOverflowRow } from '../components/ChipOverflowRow';
import type { WorkspaceClient } from './client';

const tones: Record<string, string> = {
  'grant.requested': 'pending',
  'agent-submission.submitted': 'pending',
  ...Object.fromEntries(
    [
      'credential.accessed',
      'grant.created',
      'grant.approved',
      'agent.reactivated',
      'apikey.activated',
      'account.setup-completed',
      'account.recovery-completed',
      'entry-share.delivered',
      'entry-share.confirmed',
      'org.member-joined',
      'agent-submission.approved',
      'agent-submission.used',
      'agent-submission.restored',
    ].map((type) => [type, 'success']),
  ),
  ...Object.fromEntries(
    [
      'agent.enrolled',
      'vault.created',
      'vault.updated',
      'vault.exported',
      'entry.created',
      'entry.updated',
      'org.created',
      'org.updated',
      'org.member-invited',
      'org.invitation-resent',
      'org.invitation-role-changed',
      'user.signed-up',
      'apikey.created',
      'entry-share.created',
      'entry-share.protection-changed',
      'org.member-role-changed',
      'agent-submission.rewrapped',
      'agent-submission.rewrap-source-served',
    ].map((type) => [type, 'info']),
  ),
  ...Object.fromEntries(
    [
      'auth.login-failed',
      'credential.access-denied',
      'grant.denied',
      'grant.revoked',
      'agent.blocked',
      'agent.deleted',
      'vault.deleted',
      'entry.deleted',
      'apikey.revoked',
      'apikey.deleted',
      'org.invitation-cancelled',
      'entry-share.revoked',
      'org.member-removed',
      'agent-submission.denied',
    ].map((type) => [type, 'danger']),
  ),
};
const eventTypes = [
  'entry-share.protection-changed',
  'entry-share.expired',
  'entry-share.ended',
  'entry-share.source-access-removed',
  'org.member-joined',
  'org.member-role-changed',
  'org.member-removed',
  'audit.export.requested',
  'agent-submission.submitted',
  'agent-submission.approved',
  'agent-submission.denied',
  'agent-submission.used',
  'agent-submission.rewrapped',
  'agent-submission.rewrap-source-served',
  'agent-submission.restored',
  'agent-submission.purged',
  'auth.login-failed',
  'credential.accessed',
  'credential.access-denied',
  'grant.requested',
  'grant.created',
  'grant.approved',
  'grant.denied',
  'grant.revoked',
  'grant.consumed',
  'grant.expired',
  'grant.superseded',
  'agent.enrolled',
  'agent.blocked',
  'agent.reactivated',
  'agent.deleted',
  'vault.created',
  'vault.updated',
  'vault.deleted',
  'vault.exported',
  'entry.created',
  'entry.updated',
  'entry.deleted',
  'apikey.created',
  'apikey.activated',
  'apikey.revoked',
  'apikey.deleted',
  'org.created',
  'org.updated',
  'org.member-invited',
  'org.invitation-resent',
  'org.invitation-cancelled',
  'org.invitation-role-changed',
  'user.signed-up',
  'account.setup-completed',
  'account.recovery-completed',
  'entry-share.created',
  'entry-share.delivered',
  'entry-share.confirmed',
  'entry-share.revoked',
] as const;
type AuditEventType = (typeof eventTypes)[number];
const isKnownEvent = (type: string): type is AuditEventType => (eventTypes as readonly string[]).includes(type);
const eventLabel = (type: AuditEventType): TranslationKey => `audit.event.${type}`;
const vaultWideEvents = ['grant.requested', 'grant.created', 'grant.approved', 'grant.denied', 'grant.revoked', 'grant.consumed', 'grant.expired'] as const;
const isVaultWideEvent = (type: string): type is (typeof vaultWideEvents)[number] => (vaultWideEvents as readonly string[]).includes(type);
function eventSentence(type: AuditEventType, item: AuditLogItem): TranslationKey {
  const vaultWide = !item.entryId && (item.metadata.grantType?.toLowerCase() === 'full' || Boolean(item.vaultId));
  if (isVaultWideEvent(type) && vaultWide) return `audit.sentence.full.${type}`;
  if (type === 'auth.login-failed' && !item.metadata.targetUserId) return 'audit.sentence.auth.login-failed.unknown';
  return `audit.sentence.${type}`;
}

interface SentenceSlots { actor: string; agent: string; entry: string; member: string; object: string }
// Private-use sentinels stand in for names so the translated sentence can be split into text and bold names.
const slotTokens: Record<keyof SentenceSlots, string> = {
  actor: '\uE000', agent: '\uE001', entry: '\uE002', member: '\uE003', object: '\uE004',
};
const tokenSplitter = new RegExp(`([${Object.values(slotTokens).join('')}])`);
function Sentence({ template, slots }: { template: string; slots: SentenceSlots }): React.JSX.Element {
  const byToken = Object.fromEntries((Object.keys(slotTokens) as (keyof SentenceSlots)[]).map(slot => [slotTokens[slot], slots[slot]]));
  return <>{template.split(tokenSplitter).map((part, i) => byToken[part] !== undefined ? <strong key={i}>{byToken[part]}</strong> : part)}</>;
}
const shorten = (id: string) =>
  id.length > 18 ? `${id.slice(0, 8)}…${id.slice(-6)}` : id;
const loginKey = (entry: EntryMetadata, item: AuditLogItem): TranslationKey =>
  Date.parse(entry.updatedAt) > Date.parse(item.createdAt) ? 'audit.entryLoginCurrent' : 'audit.entryLogin';
export const middleEllipsis = (value: string, max = 32) =>
  [...value].length > max ? `${[...value].slice(0, max - 13).join('')}…${[...value].slice(-12).join('')}` : value;

const methodKeys: Record<string, { icon: PopupIconName; label: TranslationKey }> = {
  inject: { icon: 'input', label: 'audit.method.inject' },
  exec: { icon: 'terminal', label: 'audit.method.exec' },
  hermes: { icon: 'agent', label: 'audit.method.hermes' },
  playwright: { icon: 'external', label: 'audit.method.playwright' },
  get: { icon: 'eye', label: 'audit.method.get' },
};
const reasonLabel = (item: AuditLogItem): TranslationKey =>
  item.eventType === 'credential.accessed' ? 'audit.reason.access' : 'audit.reason.request';

/** Keeps both ends of a long name visible; the title and screen-reader text carry the full value. */
function Chip({ className, icon, leading, value, onOpen }: { className?: string; icon: PopupIconName; leading?: React.ReactNode; value: string; onOpen?: (() => void) | undefined }): React.JSX.Element {
  const chip = (
    <span className={className} title={value}>
      {leading ?? <PopupIcon name={icon} />}
      <span className="chip-divider" aria-hidden="true" />
      <span aria-hidden="true">{middleEllipsis(value)}</span>
      <span className="sr-only">{value}</span>
    </span>
  );
  return onOpen ? <button type="button" className="audit-chip-link" onClick={onOpen}>{chip}</button> : chip;
}

export interface AuditTarget { kind: "grant" | "share"; id: string; vaultId: string; entryId?: string | undefined }
export function matchesAuditTarget(item: AuditLogItem, target: AuditTarget): boolean {
  return item.vaultId === target.vaultId && item.metadata?.[target.kind === "grant" ? "grantId" : "shareId"] === target.id;
}

export function AuditPanel({
  client,
  entries,
  entryId,
  vaultId,
  onBack,
  onOpenEntry,
  onOpenAgent,
  onOpenVault,
  target, preview = false, onViewAll,
}: {
  onOpenEntry?: ((entry: EntryMetadata) => void) | undefined;
  onOpenAgent?: ((agent: AgentIdentity) => void) | undefined;
  onOpenVault?: ((vaultId: string) => void) | undefined;
  target?: AuditTarget | undefined;
  preview?: boolean;
  onViewAll?: (() => void) | undefined;
  client: WorkspaceClient;
  entries: readonly EntryMetadata[];
  entryId?: string | undefined;
  vaultId?: string | undefined;
  onBack?: (() => void) | undefined;
}): React.JSX.Element {
  const { t, locale } = useI18n();
  const listRevision = useWorkspaceListRevision(client, 'workspace/audit');
  const [items, setItems] = useState<AuditLogItem[]>([]);
  const [members, setMembers] = useState<MemberIdentity[]>([]);
  const [agents, setAgents] = useState<AgentIdentity[]>([]);
  const [cursor, setCursor] = useState<Record<string, string> | null>(null);
  const [filter, setFilter] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const revision = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const [pageError, setPageError] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Only the last opened row keeps its details mounted (for the close animation): rendering
  // hidden details for every row doubled the Logs DOM and slowed each keystroke and page load.
  const [revealed, setRevealed] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  useEffect(
    () => () => {
      revision.current++;
    },
    [client],
  );
  async function load(next?: Record<string, string>) {
    if (next && inFlight.current) return;
    inFlight.current = true;
    setPageError(false);
    const run = ++revision.current;
    setBusy(true);
    setError(false);
    try {
      const keys = next ? Object.keys(next) : filter.length ? filter : [''];
      const pages = await Promise.all(keys.map(async key => ({ key, page: await client.send({
        type: 'workspace/audit',
        ...(key ? { eventType: key } : {}),
        ...(entryId ? { entryId } : {}),
        ...(vaultId ? { vaultId } : {}),
        ...(next?.[key] ? { cursor: next[key] } : {}),
      }) })));
      const page = { items: pages.flatMap(result => result.page.items).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id)) };
      const nextCursors = Object.fromEntries(pages.flatMap(result => result.page.nextCursor ? [[result.key, result.page.nextCursor]] : []));

      const [identities, agentIdentities] = await Promise.all([
        client.members(page.items.flatMap((item) => [item.userId, item.metadata.targetUserId, item.metadata.memberId].filter((id): id is string => Boolean(id)))),
        client.agents(page.items.flatMap((item) => (item.agentId ? [item.agentId] : []))),
      ]);
      if (revision.current !== run) return;
      setMembers(identities);
      setAgents(agentIdentities);
      setItems(previous => (next
        ? [...previous, ...page.items.filter(item => !previous.some(row => row.id === item.id))]
        : page.items).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id)));
      setCursor(Object.keys(nextCursors).length ? nextCursors : null);
    } catch (error) {
      if (revision.current === run) { setError(error); setPageError(Boolean(next)); }
    } finally {
      if (revision.current === run) { setBusy(false); inFlight.current = false; }
    }
  }
  useEffect(() => {
    setItems([]);
    setCursor(null);
    return () => {
      revision.current++;
    };
  }, [client, entryId, vaultId, filter, target?.id, target?.kind]);
  useEffect(() => { void load(); }, [client, entryId, vaultId, filter, listRevision, target?.id, target?.kind]);
  const scoped = target !== undefined;
  useEffect(() => {
    if (preview || scoped) return;
    const target = sentinel.current;
    if (!target || !cursor || busy || pageError || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(records => {
      if (records.some(record => record.isIntersecting)) void load(cursor);
    }, { root: target.closest('.audit-panel'), rootMargin: '120px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [cursor, busy, pageError, preview, scoped]);
  const agentNameOf = (id: string | null | undefined) => (id ? agents.find((agent) => agent.agentId === id)?.name : undefined);
  const memberNameOf = (id: string | null | undefined) => (id ? members.find((member) => member.userId === id)?.displayName : undefined);
  const needle = query.trim().toLocaleLowerCase();
  // Matches what the row shows: agent, resource (Entry or Vault) and author; all resolved locally.
  const searchTexts = (item: AuditLogItem) => [
    agentNameOf(item.agentId) ?? item.agentName ?? item.metadata.agentName,
    memberNameOf(item.userId) ?? item.actorName,
    memberNameOf(item.metadata.targetUserId),
    memberNameOf(item.metadata.memberId),
    entries.find((entry) => entry.id === item.entryId)?.name,
    entries.find((entry) => entry.vaultId === item.vaultId)?.vaultName,
    item.metadata.keyName,
  ];
  const matchesText = (item: AuditLogItem, text: string) =>
    searchTexts(item).some((value) => value?.toLocaleLowerCase().includes(text));
  const matchesQuery = (item: AuditLogItem) => !needle || matchesText(item, needle);
  const visibleItems = (target ? items.filter(item => matchesAuditTarget(item, target)) : items).filter(matchesQuery);
  return (
    <section
      className={`workspace-panel audit-panel${preview ? " audit-preview" : ""}`}
      aria-label={t('workspace.logs')}
    >
      <div className="workspace-toolbar">
        {preview ? <h3>{t("audit.recent")}</h3> : <>
        {entryId || target ? <EntryScopeHeader entry={entries.find(entry => entry.id === entryId && entry.vaultId === vaultId)} onBack={onBack} /> : (<FilterSelect multiple
          aria-label={t('audit.filter')}
          value={filter}
          onValueChange={setFilter}
        >
          <option value="">{t('workspace.all')}</option>
          {eventTypes.map((value) => (
            <option key={value} value={value}>
              {t(eventLabel(value))}
            </option>
          ))}
        </FilterSelect>)}
        <SearchBar value={query} onChange={setQuery} placeholder={t('audit.search')} />
        <RefreshButton busy={busy} onClick={() => { client.invalidate?.(['workspace/audit'], false); void load(); }} />
        </>}
      </div>
      {!preview && target ? <p className="audit-context-label">{t(target.kind === 'grant' ? 'audit.scopeGrant' : 'audit.scopeShare')} · {shorten(target.id)}</p> : null}
      {error ? <WorkspaceError error={error} /> : null}
      {busy && !items.length ? (
        <LoadingSkeleton />
      ) : null}
      {!busy && !error && !visibleItems.length ? (
        <p className="workspace-empty">{t(cursor && target ? 'audit.moreHistory' : 'audit.empty')}</p>
      ) : null}
      <div className="audit-list">
        {(preview ? visibleItems.slice(0, 10) : visibleItems).map((item) => {
          const entry = entries.find(
            (entry) =>
              entry.id === item.entryId &&
              (!item.vaultId || entry.vaultId === item.vaultId),
          );
          const agentIdentity = item.agentId ? agents.find((agent) => agent.agentId === item.agentId) : undefined;
          const agentName = item.agentId
            ? (agentIdentity?.name ?? item.agentName ?? item.metadata.agentName ?? shorten(item.agentId))
            : item.metadata.agentName;
          const userName = item.userId
            ? (members.find((member) => member.userId === item.userId)?.displayName ?? item.actorName ?? shorten(item.userId))
            : item.actorName;
          const targetUserId = item.eventType === 'auth.login-failed' ? item.metadata.targetUserId : undefined;
          const targetUserName = targetUserId
            ? (members.find((member) => member.userId === targetUserId)?.displayName ?? shorten(targetUserId))
            : undefined;
          const memberId = item.eventType.startsWith('org.member-') ? item.metadata.memberId : undefined;
          const memberName = memberId
            ? (members.find((member) => member.userId === memberId)?.displayName ?? shorten(memberId))
            : undefined;
          const vaultName = entry?.vaultName ?? entries.find((entry) => entry.vaultId === item.vaultId)?.vaultName
            ?? (item.vaultId ? shorten(item.vaultId) : undefined);
          const itemVaultId = item.vaultId;
          // Only directory-known agents link; a deleted agent keeps its historical name but has nothing to open.
          const openAgent = onOpenAgent && agentIdentity ? () => onOpenAgent(agentIdentity) : undefined;
          const openVault = onOpenVault && itemVaultId && entries.some((known) => known.vaultId === itemVaultId) ? () => onOpenVault(itemVaultId) : undefined;
          const method = methodKeys[item.metadata.method?.toLowerCase() ?? ''];
          const role = item.metadata.newRoles ?? item.metadata.role;
          const unknownAgent = t('audit.unknownAgent');
          const slots: SentenceSlots = {
            agent: agentName ?? unknownAgent,
            actor: item.actorType === 'agent'
              ? (agentName ?? unknownAgent)
              : t(item.actorType === 'system' ? 'audit.system' : item.actorType === 'externalRecipient' ? 'audit.recipient' : 'audit.unknownUser'),
            entry: entry?.name ?? (item.entryId ? shorten(item.entryId) : t('audit.unknownEntry')),
            member: memberName ?? t('audit.unknownUser'),
            object: targetUserName ?? (item.entryId ? (entry?.name ?? shorten(item.entryId)) : undefined)
              ?? (item.vaultId ? vaultName : undefined)
              ?? (item.eventType.startsWith('apikey.') ? item.metadata.keyName : undefined)
              ?? item.metadata.name
              ?? t('audit.object.unnamed'),
          };
          if (item.actorType === 'user' && userName) slots.actor = userName;
          const createdAt = new Date(item.createdAt);
          const scope = item.metadata.grantType?.toLowerCase();
          const shownEntry = entry ? entry.name : item.entryId ? `${t('share.unavailableEntry')} · ${shorten(item.entryId)}` : undefined;
          const exportLabel = item.eventType === 'vault.exported' && item.metadata.entryCount
            ? t('audit.chip.entries', { count: item.metadata.entryCount })
            : item.eventType === 'audit.export.requested'
              ? t(item.metadata.filtersUsed?.toLowerCase() === 'true' ? 'audit.chip.exportFiltered' : 'audit.chip.exportFull')
              : undefined;
          // Every property of the row, in the same order as the mobile details sheet.
          const detailFields = (): DetailField[] => [
            { label: t('audit.detail.who'), value: slots.actor, ...searchLink(slots.actor) },
            {
              label: t('audit.detail.event'),
              value: isKnownEvent(item.eventType) ? t(eventLabel(item.eventType)) : item.eventType,
              ...(!entryId && !target && isKnownEvent(item.eventType) ? { open: () => setFilter([item.eventType]) } : {}),
            },
            ...(([
              ['audit.detail.agent', item.actorType !== 'agent' ? agentName : undefined],
              ['audit.detail.account', targetUserName],
              ['audit.detail.member', memberName],
              ['audit.detail.role', role],
              ['audit.detail.entry', shownEntry],
              ['audit.detail.login', entry?.username ? t(loginKey(entry, item), { login: entry.username }) : undefined],
              ['audit.detail.vault', vaultName],
              ['audit.detail.method', method ? t(method.label) : undefined],
              ['audit.detail.scope', scope === 'full' ? t('audit.chip.full') : scope === 'granular' ? t('audit.scope.entry') : undefined],
              ['audit.detail.apiKey', item.eventType.startsWith('apikey.') ? item.metadata.keyName : undefined],
              ['audit.detail.export', exportLabel],
            ] satisfies [TranslationKey, string | undefined][])
              .flatMap(([label, value]) => (value ? [{ label: t(label), value, ...linkFor(label, value) }] : []))),
            ...(item.metadata.shareId ? [{ label: t('audit.detail.sharing'), value: shorten(item.metadata.shareId), mono: true }] : []),
            ...(item.metadata.ipAddress ? [{ label: t('audit.detail.ip'), value: item.metadata.ipAddress, mono: true }] : []),
            ...(item.metadata.hostname ? [{ label: t('audit.detail.host'), value: item.metadata.hostname, mono: true }] : []),
            {
              label: t('audit.detail.when'),
              value: Number.isFinite(createdAt.getTime())
                ? createdAt.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'medium' })
                : item.createdAt,
            },
          ];
          // Entries open in the Vault tab; other people and resources narrow this log by name.
          function linkFor(label: TranslationKey, value: string): Pick<DetailField, 'open'> {
            if (label === 'audit.detail.entry') return entry && onOpenEntry ? { open: () => onOpenEntry(entry) } : {};
            if (label === 'audit.detail.agent' || label === 'audit.detail.vault' || label === 'audit.detail.account' || label === 'audit.detail.member') {
              return searchLink(value);
            }
            return {};
          }
          // A name links to a search only when that search keeps this row, so ID fallbacks and "System" stay plain.
          function searchLink(value: string): Pick<DetailField, 'open'> {
            return matchesText(item, value.toLocaleLowerCase()) ? { open: () => setQuery(value) } : {};
          }
          const open = expanded === item.id;
          const detailsId = `audit-details-${item.id}`;
          const toggle = () => {
            setRevealed(item.id);
            setExpanded(current => current === item.id ? null : item.id);
          };
          return (
            <article
              key={item.id}
              className="audit-event"
              data-tone={tones[item.eventType] ?? 'neutral'}
            >
              <span className="audit-icon">
                <PopupIcon name={item.eventType.startsWith('grant.') ? (item.eventType === 'grant.requested' ? 'pending' : item.eventType === 'grant.approved' ? 'check' : 'lock') : item.eventType.startsWith('agent') ? 'agent' : item.eventType.startsWith('vault.') ? 'vault' : item.eventType.startsWith('entry-share.') ? 'share' : item.eventType.startsWith('entry.') ? 'key' : 'logs'} />
              </span>
              <div className="audit-event-content">
                <div className="audit-primary"><p>
                  {isKnownEvent(item.eventType)
                    ? <Sentence template={t(eventSentence(item.eventType, item), slotTokens)} slots={slots} />
                    : t('audit.unknownEvent', { event: item.eventType })}
                </p>
                <RelativeTime value={item.createdAt} /></div>
                <ChipOverflowRow className="audit-chips">
                  {agentName ? (
                    <Chip
                      className="audit-agent"
                      icon="agent"
                      value={agentName}
                      onOpen={openAgent}
                      leading={agentIdentity ? <AgentIcon agentId={agentIdentity.agentId} name={agentIdentity.name} iconKey={agentIdentity.iconKey} iconColor={agentIdentity.iconColor} /> : undefined}
                    />
                  ) : null}
                  {targetUserName ? <Chip icon="user" value={targetUserName} /> : null}
                  {item.actorType === 'agent' && agentName ? null : item.actorType === 'user' && userName ? (
                    <Chip icon="user" value={userName} />
                  ) : (
                    <span><PopupIcon name={item.actorType === 'externalRecipient' ? 'link' : item.actorType === 'system' ? 'settings' : 'user'} /><span className="chip-divider" aria-hidden="true" />{t(item.actorType === 'system' ? 'audit.system' : item.actorType === 'externalRecipient' ? 'audit.recipient' : 'audit.unknownActor')}</span>
                  )}
                  {memberName ? (
                    <Chip icon="user" value={memberName} />
                  ) : null}
                  {entry && !preview ? (
                    <Chip
                      className="audit-entry"
                      icon="key"
                      value={entry.name}
                      onOpen={onOpenEntry ? () => onOpenEntry(entry) : undefined}
                      leading={<EntryIcon name={entry.name} type={entry.type} {...(entry.icon ? { icon: entry.icon } : {})} {...(entry.color ? { color: entry.color } : {})} />}
                    />
                  ) : item.entryId && !entry && !preview ? (
                    <span className="audit-entry" data-unavailable="true"><PopupIcon name="key" /><span className="chip-divider" aria-hidden="true" />{t('share.unavailableEntry')} · {shorten(item.entryId)}</span>
                  ) : null}
                  {entry?.username && !preview ? (
                    <span className="audit-login" title={entry.username}><PopupIcon name="at" /><span className="chip-divider" aria-hidden="true" /><span aria-hidden="true">{t(loginKey(entry, item), { login: middleEllipsis(entry.username) })}</span><span className="sr-only">{t(loginKey(entry, item), { login: entry.username })}</span></span>
                  ) : null}
                  {vaultName && !preview ? (
                    <Chip
                      icon="vault"
                      value={vaultName}
                      onOpen={openVault}
                    />
                  ) : null}
                  {item.metadata.grantType?.toLowerCase() === 'full' ? (
                    <span><PopupIcon name="vaults" /><span className="chip-divider" aria-hidden="true" />{t('audit.chip.full')}</span>
                  ) : null}
                  {method ? <span><PopupIcon name={method.icon} /><span className="chip-divider" aria-hidden="true" />{t(method.label)}</span> : null}
                  {item.eventType.startsWith('apikey.') && item.metadata.keyName ? (
                    <Chip icon="apikey" value={item.metadata.keyName} />
                  ) : null}
                  {role && (item.eventType.startsWith('org.member-') || item.eventType.startsWith('org.invitation-')) ? (
                    <span><PopupIcon name="role" /><span className="chip-divider" aria-hidden="true" />{role}</span>
                  ) : null}
                  {item.eventType === 'vault.exported' && item.metadata.entryCount ? (
                    <span><PopupIcon name="download" /><span className="chip-divider" aria-hidden="true" />{t('audit.chip.entries', { count: item.metadata.entryCount })}</span>
                  ) : item.eventType === 'audit.export.requested' ? (
                    <span><PopupIcon name="download" /><span className="chip-divider" aria-hidden="true" />{t(item.metadata.filtersUsed?.toLowerCase() === 'true' ? 'audit.chip.exportFiltered' : 'audit.chip.exportFull')}</span>
                  ) : null}
                  {item.reason ? (
                    <button
                      type="button"
                      className="audit-reason-chip"
                      aria-expanded={open}
                      aria-controls={detailsId}
                      onClick={toggle}
                    >
                      <PopupIcon name="reason" /><span className="chip-divider" aria-hidden="true" />
                      {t('audit.reason.short')}
                      <PopupIcon name="expand" />
                    </button>
                  ) : null}
                </ChipOverflowRow>
                <div id={detailsId} className="audit-reason-reveal" data-open={open} aria-hidden={!open} inert={!open}>
                  <div>
                    {revealed === item.id ? <DetailsZone reason={item.reason} reasonLabel={t(reasonLabel(item))} fields={detailFields()} /> : null}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="audit-details-toggle"
                aria-label={t('audit.details')}
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={toggle}
              >
                <PopupIcon name="expand" />
              </button>
            </article>
          );
        })}
      </div>
      {preview && (visibleItems.length > 10 || cursor) ? <div className="audit-preview-footer"><button type="button" className="audit-more-link" onClick={onViewAll}>{t("audit.viewAll")}</button></div> : null}
      {cursor && !preview ? <div ref={sentinel} className="audit-sentinel">{busy ? <LoadingSkeleton /> : pageError ? <Button onClick={() => void load(cursor)}>{t('vault.retry')}</Button> : target ? <Button variant="subtle" onClick={() => void load(cursor)}>{t('workspace.more')}</Button> : null}</div> : null}
    </section>
  );
}
