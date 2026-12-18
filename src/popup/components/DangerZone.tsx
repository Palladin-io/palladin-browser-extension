import { useI18n } from '../i18n';

/** Keep it directly beside the exposed value or directly above the buttons it concerns. */
export function DangerZone({ children }: { children: string }): React.JSX.Element {
  const { t } = useI18n();
  return <section className="danger-zone" role="alert">
    <h3>{t('common.dangerZone')}</h3>
    <p>{children}</p>
  </section>;
}
