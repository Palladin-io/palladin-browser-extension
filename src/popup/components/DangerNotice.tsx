import { useI18n } from '../i18n';

/** Red zone directly above the actions it warns about. */
export function DangerNotice({ title, children }: { title: string; children: string }): React.JSX.Element {
  const { t } = useI18n();
  return (
    <div className="danger-notice" role="alert">
      <h3><span>{t('common.dangerZone')}</span><span aria-hidden="true">|</span>{title}</h3>
      <p>{children}</p>
    </div>
  );
}
