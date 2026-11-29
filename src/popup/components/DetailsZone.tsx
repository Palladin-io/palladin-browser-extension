import { useI18n } from '../i18n';

export interface DetailField {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

/** Neutral "Details" zone: the row's properties, then the reason across the full width. */
export function DetailsZone({ reason, reasonLabel, fields }: {
  reason?: string | null | undefined;
  reasonLabel: string;
  fields: readonly DetailField[];
}): React.JSX.Element {
  const { t } = useI18n();
  return (
    <section className="details-zone">
      <div className="details-zone-main">
        <h4>
          <span>{t('audit.details')}</span>
          {reason ? <>
            <span aria-hidden="true" className="details-zone-divider">|</span>
            <span className="details-zone-title">{reasonLabel}</span>
          </> : null}
        </h4>
        <dl className="details-zone-grid">
          {fields.map((field) => (
            <div key={field.label}>
              <dt className="details-zone-label">{field.label}</dt>
              <dd data-mono={field.mono ? 'true' : undefined}>{field.value}</dd>
            </div>
          ))}
        </dl>
      </div>
      {reason ? <p className="details-zone-reason">{reason}</p> : null}
    </section>
  );
}
