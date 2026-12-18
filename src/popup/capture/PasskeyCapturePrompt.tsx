import { useState } from 'react';
import { ENTRY_TYPE_PASSKEY } from '../../background/vault/entry-metadata';
import { PASSKEY_CAPTURE_CHANNEL, type PasskeyCaptureCommand, type PasskeyCaptureResult, type PasskeySaveReview } from '../../shared/messaging/passkey-capture';
import { FilterSelect } from '../components/FilterSelect';
import { useI18n } from '../i18n';
import { CaptureReview, type CaptureReviewStage } from './CaptureReview';

/** The site gets its answer only after the Entry is stored, so a failed save keeps the request open for a retry. */
export function PasskeyCapturePrompt({ review, send, onDone, onOpenSaved }: {
  review: PasskeySaveReview; send(command: PasskeyCaptureCommand): Promise<PasskeyCaptureResult>; onDone(): void; onOpenSaved?(): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [stage, setStage] = useState<CaptureReviewStage>(review.duplicate ? 'failed' : 'review');
  const [vaultId, setVaultId] = useState(review.defaultVaultId);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const vault = review.duplicate?.vaultName ?? review.vaults.find(item => item.id === vaultId)?.name;
  const name = review.duplicate?.name ?? review.name;

  async function save() {
    if (busy) return;
    setBusy(true); setFailed(false);
    const result = await send({ channel: PASSKEY_CAPTURE_CHANNEL, type: 'save', vaultId }).catch(() => null);
    setBusy(false);
    if (result?.status === 'saved') setStage('saved');
    else if (result?.status === 'dismissed') onDone();
    else setFailed(true);
  }
  async function useAnotherDevice() {
    await send({ channel: PASSKEY_CAPTURE_CHANNEL, type: 'another-device' }).catch(() => null);
    onDone();
  }
  return <CaptureReview title={t('passkey.saveTitle')} source={review.rpId} titled origin={review.rpId} name={name} detail={review.account}
    identity={{ name, type: ENTRY_TYPE_PASSKEY, ...(review.icon ? { icon: review.icon } : {}) }}
    stage={stage} {...(vault ? { vault } : {})} saveLabel={t('common.save')} busy={busy} disabled={!vault}
    dismissLabel={t('passkey.anotherDevice')}
    {...(failed ? { error: t('captureToast.error') } : {})}
    {...(review.duplicate ? { failure: t('passkey.duplicate', { vault: review.duplicate.vaultName }) } : {})}
    {...(stage === 'saved' && onOpenSaved ? { onIdentity: onOpenSaved } : {})}
    onReview={() => setStage('review')} onSave={() => void save()} onDismiss={() => void useAnotherDevice()} onDone={onDone}>
    <div className="capture-vault-choice">
      <label className="field-label">{t('captureReview.vault')}</label>
      <FilterSelect floating aria-label={t('captureReview.vault')} value={vaultId} disabled={busy} onValueChange={setVaultId}>
        {review.vaults.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </FilterSelect>
      {review.login ? <p className="capture-field-hint">{t('passkey.loginExists', { vault: review.login.vaultName })}</p> : null}
    </div>
  </CaptureReview>;
}
