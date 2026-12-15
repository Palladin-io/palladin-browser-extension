import { useEffect, useRef, useState, type FormEvent } from 'react';
import { WorkspaceClientError, type WorkspaceClient } from './client';
import type { VaultClient } from '../vault/client';
import { Button } from '../components/Button';
import { FormInput } from '../components/FormInput';
import { PopupIcon } from '../components/PopupIcon';
import { RiskZone } from '../components/RiskZone';
import { useI18n } from '../i18n';

const VISIBLE_MS = 20_000;

/** The key signs in by itself, so each reveal or copy needs the master password again. */
export function PasskeyKeyField({ client, vaultClient, vaultId, entryId }: {
  client: WorkspaceClient; vaultClient: VaultClient; vaultId: string; entryId: string;
}): React.JSX.Element {
  const { t } = useI18n();
  const [intent, setIntent] = useState<'reveal' | 'copy' | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [exposed, setExposed] = useState(false);
  const active = useRef(true);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; timers.current.forEach(clearTimeout); };
  }, []);
  function conceal() {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setValue(null); setExposed(false); setCopied(false);
  }
  function ask(next: 'reveal' | 'copy' | null) { setIntent(next); setPassword(''); setError(''); }
  async function copy(key: string) {
    await navigator.clipboard.writeText(key);
    await vaultClient.armClipboardClear();
    if (!active.current) return;
    setCopied(true);
    timers.current.push(setTimeout(() => setCopied(false), 1500));
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!password || busy) return;
    setBusy(true); setError('');
    try {
      const result = await client.send({ type: 'workspace/passkey-key', vaultId, entryId, masterPassword: password });
      if (!active.current) return;
      if (intent === 'copy') await copy(result.value);
      else setValue(result.value);
      if (!active.current) return;
      ask(null); setExposed(true);
      timers.current.push(setTimeout(conceal, VISIBLE_MS));
    } catch (failure) {
      if (active.current) setError(t(failure instanceof WorkspaceClientError && failure.code === 'wrong-password' ? 'error.invalidPassword' : 'workspace.error'));
    } finally { if (active.current) setBusy(false); }
  }
  return <div className="detail-field passkey-key">
    <div className="passkey-key-row">
      <span><small>{t('passkey.privateKey')}</small>
        <span className="detail-field-value" data-revealed={value !== null || undefined} tabIndex={value === null ? undefined : 0}>{value ?? '••••••••••••'}</span></span>
      <div className="field-actions">
        <button type="button" className="toolbar-icon" aria-label={t(value ? 'field.hide' : 'field.show')} title={t(value ? 'field.hide' : 'field.show')} disabled={busy}
          onClick={() => value ? conceal() : ask('reveal')}><PopupIcon name={value ? 'eye-off' : 'eye'} /></button>
        <button type="button" className="toolbar-icon" aria-label={t('passkey.copyKey')} title={t('passkey.copyKey')} disabled={busy}
          onClick={() => value ? void copy(value).catch(() => setError(t('workspace.error'))) : ask('copy')}>
          <PopupIcon name={copied ? 'check' : 'copy'} /><span className="sr-only">{t(copied ? 'common.copied' : 'field.copy')}</span></button>
      </div>
    </div>
    {intent ? <form key={intent} className="passkey-key-prompt" onSubmit={event => void submit(event)} noValidate>
      <FormInput label={t('auth.masterPassword')} type="password" autoComplete="current-password" autoFocus value={password} error={error} disabled={busy}
        onChange={event => setPassword(event.target.value)} />
      <div className="workspace-actions">
        <Button variant="subtle" disabled={busy} onClick={() => ask(null)}>{t('common.cancel')}</Button>
        <Button type="submit" loading={busy} disabled={!password}>{t(intent === 'copy' ? 'field.copy' : 'field.show')}</Button>
      </div>
    </form> : error ? <p role="alert">{error}</p> : null}
    {exposed ? <RiskZone tone="danger">{t('passkey.keyWarning')}</RiskZone> : null}
  </div>;
}
