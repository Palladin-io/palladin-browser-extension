import type { ReactNode } from 'react';
import { useI18n } from '../i18n';

/** The web panel's InfoZone: DangerZone geometry in the calm info colour. */
export function InfoZone({ title, children }: { title: string; children: ReactNode }): React.JSX.Element {
  const { t } = useI18n();
  return (
    <section className="info-zone">
      <h4>
        <span className="info-zone-kind">{t('zone.info')}</span>
        <span aria-hidden="true" className="info-zone-divider">|</span>
        <span>{title}</span>
      </h4>
      <div className="info-zone-body">{children}</div>
    </section>
  );
}
