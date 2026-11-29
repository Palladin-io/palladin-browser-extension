import { useI18n } from '../i18n';
import { PopupIcon } from './PopupIcon';

export interface DetailField {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
  /** Opens the related view or narrows the log to this value, as on mobile. */
  readonly open?: () => void;
}

function DetailGrid({ fields }: { fields: readonly DetailField[] }): React.JSX.Element {
  return (
    <dl className="details-zone-grid">
      {fields.map((field) => (
        <div key={field.label}>
          {field.open ? (
            <button type="button" onClick={field.open}>
              <DetailValue field={field} />
              <PopupIcon name="chevron" />
            </button>
          ) : <DetailValue field={field} />}
        </div>
      ))}
      {fields.length % 2 ? <div aria-hidden="true" /> : null}
    </dl>
  );
}

function DetailValue({ field }: { field: DetailField }): React.JSX.Element {
  return (
    <span className="details-zone-value">
      <dt className="details-zone-label">{field.label}</dt>
      <dd data-mono={field.mono ? 'true' : undefined}>{field.value}</dd>
    </span>
  );
}

/** Neutral "Details" zone: the reason first, then the row's properties below a full-width separator. */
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
        {reason ? <p className="details-zone-reason">{reason}</p> : null}
      </div>
      <DetailGrid fields={fields} />
    </section>
  );
}
