import type { EntryMetadata } from '../../background/vault/entry-metadata';
import { useI18n } from '../i18n';
import { EntryIcon } from './EntryIcon';
import { PopupIcon } from './PopupIcon';

export function ScopeHeader({ icon, name, onBack }: { icon?: React.ReactNode; name: string; onBack?: (() => void) | undefined }) {
  const { t } = useI18n();
  return <div className="entry-scope-header">
    {onBack ? <button type="button" className="toolbar-icon" onClick={onBack} aria-label={t('common.back')} title={t('common.back')}><PopupIcon name="back" /></button> : null}
    {icon}
    <strong title={name}>{name}</strong>
  </div>;
}

export function EntryScopeHeader({ entry, onBack }: { entry?: EntryMetadata | undefined; onBack?: (() => void) | undefined }) {
  const { t } = useI18n();
  return <ScopeHeader name={entry?.name ?? t('grant.entry')} onBack={onBack}
    icon={entry ? <EntryIcon name={entry.name} type={entry.type} {...(entry.icon ? { icon: entry.icon } : {})} /> : null} />;
}
