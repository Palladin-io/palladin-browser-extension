import { useEffect, useMemo, useRef, useState } from 'react';
import { clipboardCopyAvailable } from '@shared/config/build-target';
import type { EntryMetadata } from '../../background/vault/entry-metadata';
import { ENTRY_TYPE_CREDENTIAL, ENTRY_TYPE_KEY } from '../../background/vault/entry-metadata';
import { isGenericEntryType } from '../vault/entry-type';
import type { AgentIdentity } from '../../shared/workspace/contracts';
import type { SubmissionListItem, SubmissionReview } from '../../shared/workspace/commands';
import { AgentIcon } from '../components/AgentIcon';
import { Button } from '../components/Button';
import { EntryAutocomplete } from '../components/EntryAutocomplete';
import { EntryIcon } from '../components/EntryIcon';
import { FormInput } from '../components/FormInput';
import { NameLink } from '../components/NameLink';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { PinnedActions } from '../components/PinnedActions';
import { PopupIcon } from '../components/PopupIcon';
import { RelativeTime } from '../components/RelativeTime';
import { useI18n, type TranslationKey } from '../i18n';
import { createVaultClient, type VaultClient } from '../vault/client';
import { WorkspaceClientError, type WorkspaceClient } from './client';

const SUBMISSION_KIND_UPDATE = 2;
const SUBMISSION_ENTRY_TYPE_KEY = 0;
const REVEAL_MS = 20_000;

const failures: Partial<Record<string, TranslationKey>> = {
  'approver-keys': 'submission.keysUnavailable',
  unverified: 'submission.unverified',
  'submission-decided': 'submission.alreadyDecided',
  'agent-has-access': 'submission.agentHasAccess',
  'secret-not-nfc': 'submission.secretNotNfc',
  'used-by-mcp': 'submission.usedByMcp',
};
type Conflict = 'stale-target' | 'type-mismatch';

/** The Entry an approval wrote, otherwise the one the Agent proposed to change. */
export function submissionEntry(item: SubmissionListItem, entries: readonly EntryMetadata[]): EntryMetadata | undefined {
  const entryId = item.decisionEntryId ?? item.target.entryId;
  const vaultId = item.decisionVaultId ?? item.target.vaultId;
  return entries.find(entry => entry.id === entryId && entry.vaultId === vaultId);
}

export function SubmissionDetail({ client, vaultClient, item, agent, entries, decidedByName, onDecided, onOpenAgent, onOpenEntry }: {
  client: WorkspaceClient;
  vaultClient?: VaultClient | undefined;
  item: SubmissionListItem;
  agent?: AgentIdentity | undefined;
  entries: readonly EntryMetadata[];
  decidedByName?: string | undefined;
  onDecided: () => void;
  onOpenAgent?: ((agent: AgentIdentity) => void) | undefined;
  onOpenEntry?: ((entry: EntryMetadata) => void) | undefined;
}): React.JSX.Element {
  const { t } = useI18n();
  const clipboard = useMemo(() => vaultClient ?? createVaultClient(), [vaultClient]);
  const approved = item.state === 'approved';
  const decided = approved || item.state === 'trashed';
  const [review, setReview] = useState<SubmissionReview | null>(null);
  const [failure, setFailure] = useState<TranslationKey | null>(null);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'new' | 'update'>(item.submissionKind === SUBMISSION_KIND_UPDATE ? 'update' : 'new');
  const [label, setLabel] = useState('');
  const [chosenVaultId, setVaultId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const mounted = useRef(true);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => {
    // StrictMode runs setup, cleanup and setup again; the second setup must re-arm the flag.
    mounted.current = true;
    return () => {
      mounted.current = false;
      timers.current.forEach(clearTimeout);
    };
  }, []);

  const target = review?.target.entryId
    ? entries.find(entry => entry.id === review.target.entryId && entry.vaultId === review.target.vaultId)
    : submissionEntry(item, entries);
  useEffect(() => {
    // An approved submission has no ciphertext left; a denied one stays closed until it is restored.
    if (decided) return;
    let active = true;
    void client.send({ type: 'workspace/review-submission', submissionId: item.submissionId })
      .then(data => {
        if (!active) return;
        setReview(data);
        setLabel(data.label ?? '');
      })
      .catch(error => { if (active) setFailure(failureKey(error, 'submission.loadFailed')); });
    return () => { active = false; };
  }, [client, item.submissionId, decided]);

  const vaults = review?.vaults ?? [];
  const vaultOptions = useMemo(() => vaults.map(vault => ({ id: vault.id, name: vault.name, icon: 'security' })), [vaults]);
  const writable = (id: string | null | undefined) => Boolean(id) && vaults.some(vault => vault.id === id);
  const vaultId = writable(chosenVaultId) ? chosenVaultId!
    : writable(review?.target.suggestedVaultId) ? review!.target.suggestedVaultId! : vaults[0]?.id ?? '';
  const isNew = mode === 'new';
  const entryType = (review ? review.entryType === 'key' : item.entryType === SUBMISSION_ENTRY_TYPE_KEY) ? ENTRY_TYPE_KEY : ENTRY_TYPE_CREDENTIAL;
  const content = review?.content;
  const proposedRename = !isNew && review?.label?.trim() && review.label.trim() !== target?.name ? review.label.trim() : null;
  const duplicate = isNew && review?.entryType === 'credential' && content?.urlDomain && content.username
    ? entries.find(entry => entry.type === ENTRY_TYPE_CREDENTIAL && entry.urlDomain === content.urlDomain && entry.username === content.username)
    : undefined;
  const unsupportedTarget = !isNew && target !== undefined && !isGenericEntryType(target.type);
  const canApprove = Boolean(review) && !busy && !conflict && (isNew ? Boolean(label.trim() && vaultId) && review!.canCreate : !unsupportedTarget);

  async function decide(action: 'approve' | 'deny' | 'restore') {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await client.send(action === 'approve'
        ? isNew
          ? { type: 'workspace/approve-submission', mode: 'new', submissionId: item.submissionId, vaultId, label: label.trim() }
          : { type: 'workspace/approve-submission', mode: 'update', submissionId: item.submissionId }
        : { type: action === 'deny' ? 'workspace/deny-submission' : 'workspace/restore-submission', submissionId: item.submissionId });
      if (mounted.current) onDecided();
    } catch (error) {
      if (!mounted.current) return;
      const code = error instanceof WorkspaceClientError ? error.code : null;
      if (action === 'approve' && (code === 'stale-target' || code === 'type-mismatch')) setConflict(code);
      else setFailure(failureKey(error, action === 'approve' ? 'submission.approveFailed' : 'submission.decisionFailed'));
      if (code === 'submission-decided') onDecided();
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function saveAsNew() {
    setConflict(null);
    setMode('new');
    if (!label.trim() && target?.name) setLabel(target.name);
  }

  async function read(fieldId: string, copy: boolean) {
    setFailure(null);
    try {
      const { value } = await client.send({ type: 'workspace/submission-field', submissionId: item.submissionId, fieldId });
      if (!mounted.current) return;
      if (copy) {
        await navigator.clipboard.writeText(value);
        await clipboard.armClipboardClear();
        if (!mounted.current) return;
        setCopied(fieldId);
        timers.current.push(setTimeout(() => setCopied(null), 1500));
        return;
      }
      setRevealed(previous => ({ ...previous, [fieldId]: value }));
      timers.current.push(setTimeout(() => setRevealed(({ [fieldId]: _hidden, ...rest }) => rest), REVEAL_MS));
    } catch (error) {
      if (mounted.current) setFailure(failureKey(error, 'submission.loadFailed'));
    }
  }

  const copyButton = (id: string, value?: string) => clipboardCopyAvailable ? (
    <button className="toolbar-icon" aria-label={t('field.copy')} title={t('field.copy')}
      onClick={() => value === undefined ? void read(id, true) : void navigator.clipboard?.writeText(value).then(() => {
        if (!mounted.current) return;
        setCopied(id);
        timers.current.push(setTimeout(() => setCopied(null), 1500));
      }, () => undefined)}>
      <PopupIcon name={copied === id ? 'check' : 'copy'} />
    </button>
  ) : null;
  const textRow = (id: string, labelText: string, value: string | null | undefined, copyable = true) =>
    value === null || value === undefined ? null : (
      <div className="detail-field" key={id}>
        <span><small>{labelText}</small><span className="detail-field-value">{value}</span></span>
        {copyable ? <div className="field-actions">{copyButton(id, value)}</div> : null}
      </div>
    );
  const secretRow = (id: string, labelText: string) => (
    <div className="detail-field" key={id}>
      <span><small>{labelText}</small><span className="detail-field-value">{revealed[id] ?? '••••••••••••'}</span></span>
      <div className="field-actions">
        <button className="toolbar-icon" aria-label={t(revealed[id] ? 'field.hide' : 'field.show')} title={t(revealed[id] ? 'field.hide' : 'field.show')}
          onClick={() => revealed[id] !== undefined ? setRevealed(({ [id]: _hidden, ...rest }) => rest) : void read(id, false)}>
          <PopupIcon name={revealed[id] !== undefined ? 'eye-off' : 'eye'} />
        </button>
        {copyButton(id)}
      </div>
    </div>
  );

  return (
    <div className="entry-detail grant-detail pinned-detail submission-detail">
      <div className="grant-summary-card submission-agent">
        <div className="grant-agent-line">
          <AgentIcon name={item.agentName} agentId={item.agentId} iconKey={agent?.iconKey} iconColor={agent?.iconColor} />
          <span className="grant-agent-identity">
            <strong title={item.agentName}><NameLink name={item.agentName} onOpen={agent && onOpenAgent ? () => onOpenAgent(agent) : undefined} /></strong>
            <small>{t(item.submissionKind === SUBMISSION_KIND_UPDATE ? 'submission.proposesUpdate' : 'submission.proposesNew')}</small>
          </span>
          {decided ? <span className="grant-status" data-status={approved ? 'active' : 'denied'}>{t(approved ? 'submission.approved' : 'submission.denied')}</span> : null}
        </div>
      </div>

      {failure ? <p className="entry-status vault-error" role="alert">{t(failure)}</p> : null}
      {!decided && !review && !failure ? <LoadingSkeleton /> : null}
      {duplicate ? (
        <p className="entry-status" role="status">{t('submission.duplicate', { label: duplicate.name, vault: duplicate.vaultName })}</p>
      ) : null}
      {unsupportedTarget ? <p className="entry-status" role="status">{t('entry.unsupportedUpdate')}</p> : null}
      {conflict ? (
        <section className="grant-purpose submission-information" role="alert">
          <h4>{t(conflict === 'stale-target' ? 'submission.staleTitle' : 'submission.typeMismatchTitle')}</h4>
          {review?.canCreate ? (
            <Button variant="secondary" disabled={busy} onClick={saveAsNew}>{t('submission.saveAsNew')}</Button>
          ) : null}
        </section>
      ) : null}

      <div className="submission-card">
        {isNew && review ? (
          <div className="submission-edit-band">
            <EntryIcon name={label || t('submission.newEntry')} type={entryType} {...(review.icon ? { icon: review.icon } : {})} />
            <FormInput label={t('submission.name')} value={label} maxLength={256} onChange={event => setLabel(event.target.value)} disabled={busy} />
            <EntryAutocomplete label={t('submission.vault')} placeholder={t('submission.searchVaults')} options={vaultOptions} value={vaultId}
              onValueChange={setVaultId} showIcon disabled={busy || vaultOptions.length === 0} />
          </div>
        ) : null}
        <div className="detail-fields">
          {!isNew || approved ? (
            <>
              <div className="detail-field">
                <span><small>{t('submission.entry')}</small><span className="detail-field-value" title={target?.name}>{target
                  ? <NameLink name={target.name} onOpen={onOpenEntry ? () => onOpenEntry(target) : undefined} />
                  : approved ? '—' : t('submission.unknownEntry')}</span></span>
                {target ? <EntryIcon name={target.name} type={target.type} {...(target.icon ? { icon: target.icon } : {})} {...(target.color ? { color: target.color } : {})} /> : null}
              </div>
              {proposedRename ? textRow('label', t('submission.newName'), proposedRename, false) : null}
              <div className="detail-field">
                <span><small>{t('submission.vault')}</small><span className="detail-field-value">{target?.vaultName ?? (approved ? '—' : '')}</span></span>
                <EntryIcon name={target?.vaultName ?? ''} type={ENTRY_TYPE_CREDENTIAL} icon="security" />
              </div>
            </>
          ) : null}
          {textRow('description', t('submission.description'), review?.description, false)}
          {textRow('username', t('submission.username'), content?.username)}
          {content?.hasPassword ? secretRow('password', t(item.submissionKind === SUBMISSION_KIND_UPDATE ? 'submission.newPassword' : 'submission.password')) : null}
          {content?.hasValue ? secretRow('value', t('submission.value')) : null}
          {textRow('url', t('submission.url'), content?.url)}
          {textRow('notes', t('submission.notes'), content?.notes, false)}
          {content?.customFields.map(field => field.value === null
            ? secretRow(field.id, field.label ?? t('field.custom'))
            : textRow(field.id, field.label ?? t('field.custom'), field.value, field.type === 'text'))}
          <div className="detail-field">
            <span><small>{t('submission.type')}</small><span className="detail-field-value">{t(entryType === ENTRY_TYPE_KEY ? 'submission.typeKey' : 'submission.typeCredential')}</span></span>
          </div>
          <div className="detail-field">
            <span><small>{t('submission.submitted')}</small><span className="detail-field-value"><RelativeTime value={item.createdAt} /></span></span>
          </div>
          {decided ? (
            <>
              <div className="detail-field">
                <span><small>{t('submission.decided')}</small><span className="detail-field-value">{item.decidedAt ? <RelativeTime value={item.decidedAt} /> : '—'}</span></span>
              </div>
              <div className="detail-field">
                <span><small>{t('submission.decidedBy')}</small><span className="detail-field-value">{item.decidedBy ? decidedByName ?? t('audit.unknownUser') : '—'}</span></span>
              </div>
            </>
          ) : null}
        </div>
      </div>

      {!isNew && !decided && review?.replacesSecret ? (
        <section className="grant-purpose submission-information">
          <h4>{t('submission.information')} | {t('submission.updateWarningTitle')}</h4>
          <p>{t('submission.updateWarning')}</p>
        </section>
      ) : null}

      {approved ? null : <PinnedActions single={decided}>
        {decided ? (
          <Button variant="secondary" loading={busy} onClick={() => void decide('restore')}>{t('submission.restore')}</Button>
        ) : (
          <>
            <Button variant="danger" disabled={busy} onClick={() => void decide('deny')}>{t('submission.deny')}</Button>
            <Button variant="positive" loading={busy} disabled={!canApprove} onClick={() => void decide('approve')}>{t('submission.approve')}</Button>
          </>
        )}
      </PinnedActions>}
    </div>
  );
}

function failureKey(error: unknown, fallback: TranslationKey): TranslationKey {
  return (error instanceof WorkspaceClientError ? failures[error.code] : undefined) ?? fallback;
}
