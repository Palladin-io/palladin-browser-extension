import { useState } from 'react';
import { ENTRY_TYPE_BANK_ACCOUNT, ENTRY_TYPE_CREDENTIAL, ENTRY_TYPE_CREDIT_CARD, ENTRY_TYPE_KEY, ENTRY_TYPE_PASSKEY, ENTRY_TYPE_SCRIPT } from '../../background/vault/entry-metadata';
import { SHARE_SAVE_FRAME_CHANNEL, type ShareSaveFrameCommand, type ShareSaveFrameResult, type ShareSaveReview } from '../../shared/messaging/share-save';
import { FilterSelect } from '../components/FilterSelect';
import { useI18n } from '../i18n';
import { CaptureReview, type CaptureReviewStage } from './CaptureReview';

const ENTRY_TYPES = { key: ENTRY_TYPE_KEY, credential: ENTRY_TYPE_CREDENTIAL, script: ENTRY_TYPE_SCRIPT,
  creditCard: ENTRY_TYPE_CREDIT_CARD, passkey: ENTRY_TYPE_PASSKEY, bankAccount: ENTRY_TYPE_BANK_ACCOUNT } as const;

/** The page gets no answer from this window; a save refused before its request can be retried until the handoff expires. */
export function ShareSaveCapturePrompt({ review, send, onDone }: {
  review: ShareSaveReview; send(command: ShareSaveFrameCommand): Promise<ShareSaveFrameResult>; onDone(): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [stage, setStage] = useState<CaptureReviewStage>('review');
  const [vaultId, setVaultId] = useState(review.vaults[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const vault = review.vaults.find(item => item.id === vaultId)?.name;

  async function save() {
    if (busy) return;
    setBusy(true); setFailed(false);
    const result = await send({ channel: SHARE_SAVE_FRAME_CHANNEL, type: 'save', vaultId }).catch(() => null);
    setBusy(false);
    if (result?.status === 'saved') setStage('saved');
    else if (result?.status === 'stale') onDone();
    else setFailed(true);
  }
  async function cancel() {
    await send({ channel: SHARE_SAVE_FRAME_CHANNEL, type: 'cancel' }).catch(() => null);
    onDone();
  }
  return <CaptureReview title={t(`shareSave.title.${review.entryType}`)} source={null} titled origin=""
    name={review.title} detail={review.account ?? t(`shareSave.type.${review.entryType}`)}
    identity={{ name: review.title, type: ENTRY_TYPES[review.entryType] }}
    stage={stage} {...(vault ? { vault } : {})} saveLabel={t('common.save')} busy={busy} disabled={!vault}
    dismissLabel={t('shareSave.cancel')} {...(failed ? { error: t('captureToast.error') } : {})}
    onReview={() => setStage('review')} onSave={() => void save()} onDismiss={() => void cancel()} onDone={onDone}>
    <div className="capture-vault-choice">
      <label className="field-label">{t('captureReview.vault')}</label>
      <FilterSelect floating aria-label={t('captureReview.vault')} value={vaultId} disabled={busy} onValueChange={setVaultId}>
        {review.vaults.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </FilterSelect>
    </div>
  </CaptureReview>;
}
