import { useI18n } from '../i18n';

export interface DetailField {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}

/** Neutral "Details" zone: the reason, then a grid of the row's properties. */
export function DetailsZone({ reason, reasonLabel, fields }: {
  reason?: string | null | undefined;
  reasonLabel: string;
  fields: readonly DetailField[];
}): React.JSX.Element {
  const { t } = useI18n();
  return (
    <section className="details-zone">
      <h4>{t('audit.details')}</h4>
      {reason ? (
        <div className="details-zone-reason">
          <p className="details-zone-label">{reasonLabel}</p>
          <p className="details-zone-reason-text">{reason}</p>
        </div>
      ) : null}
      <dl className="details-zone-grid">
        {fields.map((field) => (
          <div key={field.label}>
            <dt className="details-zone-label">{field.label}</dt>
            <dd data-mono={field.mono ? 'true' : undefined}>{field.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
