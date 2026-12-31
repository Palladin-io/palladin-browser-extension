import { EntryTotpField } from './EntryTotpField';
import { DangerZone } from '../components/DangerZone';
import { RelativeTime } from '../components/RelativeTime';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { PopupIcon } from '../components/PopupIcon';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { EntryFieldView, EntrySignInView } from '../../shared/workspace/commands';
import { SignInMethodField } from './SignInMethodField';
import { formatIban } from '@shared/iban';
import type { WorkspaceClient } from './client';
import type { VaultClient } from '../vault/client';
import { useI18n, type TranslationKey } from '../i18n';

const labels: Record<string, TranslationKey> = {
  'credential.username': 'entry.username',
  'credential.password': 'entry.password',
  'credential.url': 'detail.website',
  'key.value': 'detail.key',
  'key.url': 'detail.website',
  'script.source': 'field.script',
  'script.interpreter': 'field.interpreter',
  'creditCard.cardholderName': 'field.cardholder',
  'creditCard.cardNumber': 'field.cardNumber',
  'creditCard.cvv': 'field.cvv',
  'creditCard.expiryMonth': 'field.expiryMonth',
  'creditCard.expiryYear': 'field.expiryYear',
  'creditCard.billingAddress': 'field.billing',
  'bankAccount.iban': 'bank.iban',
  'bankAccount.accountHolder': 'bank.holder',
  'bankAccount.bankName': 'bank.name',
  'bankAccount.bic': 'bank.bic',
  'passkey.rpId': 'passkey.service',
  'passkey.username': 'passkey.account',
  'passkey.algorithm': 'passkey.signature',
  'passkey.createdAt': 'share.createdAt',
  'passkey.privateKey': 'passkey.privateKey',
  description: 'field.description',
  notes: 'field.notes',
};
const PASSKEY_KEY_FIELD = 'passkey.privateKey';
/** Facts about the passkey, not values anyone pastes elsewhere. */
const informational = new Set(['passkey.algorithm', 'passkey.createdAt']);
export function EntryFields({
  client,
  vaultClient,
  vaultId,
  entryId,
}: {
  client: WorkspaceClient;
  vaultClient: VaultClient;
  vaultId: string;
  entryId: string;
}): React.JSX.Element {
  const { t } = useI18n();
  const [loading, setLoading] = useState(true);
  const [fields, setFields] = useState<EntryFieldView[]>([]);
  const [signIn, setSignIn] = useState<EntrySignInView | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const active = useRef(true);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => {
    active.current = true;
    void client
      .send({ type: 'workspace/detail', vaultId, entryId })
      .then((result) => {
        if (!active.current) return;
        setFields(result.fields);
        setSignIn(result.signIn ?? null);
      })
      .catch(() => {
        if (active.current) setError(true);
      }).finally(() => { if (active.current) setLoading(false); });
    return () => {
      active.current = false;
      timers.current.forEach(clearTimeout);
    };
  }, [client, vaultId, entryId]);
  async function read(field: EntryFieldView, copy: boolean) {
    setBusy(field.id);
    setError(false);
    try {
      // A copied passkey is the whole passkey as an importable CXF file; showing it reveals only the key.
      const result = copy && field.id === PASSKEY_KEY_FIELD
        ? await client.send({ type: 'workspace/passkey-cxf', vaultId, entryId })
        : await client.send({ type: 'workspace/field', vaultId, entryId, fieldId: field.id });
      if (!active.current) return;
      if (copy) {
        await navigator.clipboard.writeText(result.value);
        await vaultClient.armClipboardClear();
        if (active.current) {
          setCopied(field.id);
          timers.current.push(setTimeout(() => setCopied(null), 1500));
        }
      } else {
        setRevealed((previous) => ({ ...previous, [field.id]: result.value }));
        timers.current.push(
          setTimeout(
            () =>
              setRevealed((previous) => {
                const next = { ...previous };
                delete next[field.id];
                return next;
              }),
            20_000,
          ),
        );
      }
    } catch {
      if (active.current) setError(true);
    } finally {
      if (active.current) setBusy(null);
    }
  }
  return (
    <>
      {loading ? <LoadingSkeleton /> : null}
      <div className="detail-fields">
        {fields
          .map((field) => field.type === 'totp' ? <EntryTotpField key={field.id} client={client} vaultClient={vaultClient} vaultId={vaultId} entryId={entryId} fieldId={field.id} label={field.label} /> : (
            <Fragment key={field.id}>
            <div className="detail-field">
              <span>
                <small>
                  {field.label ||
                    (labels[field.id]
                      ? t(labels[field.id]!)
                      : t('field.custom'))}
                </small>
                <span className="detail-field-value">
                  {field.id === 'passkey.createdAt' && field.value ? <RelativeTime value={field.value} />
                    : field.id === 'passkey.algorithm' && field.value ? t(field.value.startsWith('ML-DSA') ? 'passkey.postQuantum' : 'passkey.standard', { algorithm: field.value })
                    : revealed[field.id] ?? (field.id === 'bankAccount.iban' && field.value ? formatIban(field.value) : field.value) ?? '••••••••••••'}
                </span>
              </span>
              {informational.has(field.id) ? null : <div className="field-actions">
                {field.value === null ? (
                  <button
                    className="toolbar-icon"
                    aria-label={t(revealed[field.id] ? "field.hide" : "field.show")}
                    title={t(revealed[field.id] ? "field.hide" : "field.show")}
                    disabled={busy !== null}
                    onClick={() =>
                      revealed[field.id]
                        ? setRevealed((previous) => {
                            const next = { ...previous };
                            delete next[field.id];
                            return next;
                          })
                        : void read(field, false)
                    }
                  >
                    <PopupIcon name={revealed[field.id] ? "eye-off" : "eye"} />
                  </button>
                ) : null}
                <button
                  className="toolbar-icon"
                  aria-label={
                    field.id === PASSKEY_KEY_FIELD
                      ? t('passkey.copy')
                      : field.id === 'credential.password'
                      ? t('vault.copyPassword')
                      : field.id === 'credential.username'
                        ? t('vault.copyUsername')
                        : t("field.copy")
                  }
                  disabled={busy !== null}
                  onClick={() => void read(field, true)}
                >
                  <PopupIcon name={copied === field.id ? "check" : "copy"} /><span className="sr-only">{t(copied === field.id ? "common.copied" : "field.copy")}</span>
                </button>
              </div>}
            </div>
            {field.id === PASSKEY_KEY_FIELD && revealed[field.id] ? <DangerZone>{t('passkey.keyWarning')}</DangerZone> : null}
            </Fragment>
          ))}
        {signIn ? <SignInMethodField client={client} vaultId={vaultId} entryId={entryId} view={signIn} onChanged={setSignIn} /> : null}
      </div>
      {error ? <p role="alert">{t('workspace.error')}</p> : null}
    </>
  );
}
