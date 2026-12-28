import { useI18n } from '../i18n';

/** DangerZone's layout with the warning accent, for a risky choice the user may still make. */
export function WarningZone({ title, children }: { title: string; children: string }): React.JSX.Element {
  const { t } = useI18n();
  return <section className="warning-zone" role="alert">
    <h3><span className="warning-zone-label">{t('common.warningZone')}</span><span className="warning-zone-separator" aria-hidden="true">|</span><span>{title}</span></h3>
    <p>{children}</p>
  </section>;
}
