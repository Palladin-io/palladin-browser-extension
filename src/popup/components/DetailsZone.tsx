import type { ReactNode } from 'react';
import { useI18n } from '../i18n';

/** Neutral zone with the InfoZone geometry: "Details" header with an optional title. */
export function DetailsZone({ title, children }: { title?: string | undefined; children: ReactNode }): React.JSX.Element {
  const { t } = useI18n();
  return (
    <section className="details-zone">
      <h4>
        <span>{t('audit.details')}</span>
        {title ? <>
          <span aria-hidden="true" className="details-zone-divider">|</span>
          <span className="details-zone-title">{title}</span>
        </> : null}
      </h4>
      <div className="details-zone-body">{children}</div>
    </section>
  );
}
