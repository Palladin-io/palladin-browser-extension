import { useI18n } from '../i18n';

/** Coloured-label zone shared by warnings and dangers; keep it next to the value or buttons it concerns. */
export function RiskZone({ tone, children }: { tone: 'warning' | 'danger'; children: string }): React.JSX.Element {
  const { t } = useI18n();
  return <section className="risk-zone" data-tone={tone} role={tone === 'danger' ? 'alert' : 'note'}>
    <h3>{t(tone === 'danger' ? 'common.dangerZone' : 'totpCapture.warning')}</h3>
    <p>{children}</p>
  </section>;
}
