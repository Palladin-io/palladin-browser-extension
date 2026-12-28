import type { ReactNode } from 'react';
import { Button } from '../components/Button';
import { useI18n } from '../i18n';
import { McpDialog } from './McpDialog';
import { SuppliedText } from './SuppliedText';

/** Confirms replacing one connection value (provider account, API key host) with another. */
export function McpChangeDialog({ title, current, next, confirmLabel, busy, confirmDisabled = false, onConfirm, onCancel, children }: {
  title: string;
  current: { label: string; value: string };
  next: { label: string; value: string };
  confirmLabel: string;
  busy: boolean;
  confirmDisabled?: boolean;
  onConfirm(): void;
  onCancel(): void;
  /** Consequence shown directly above the actions. */
  children?: ReactNode;
}): React.JSX.Element {
  const { t } = useI18n();
  return (
    <McpDialog title={title} busy={busy} onClose={onCancel} footer={<>
      <Button variant="subtle" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
      <Button loading={busy} disabled={busy || confirmDisabled} onClick={onConfirm}>{confirmLabel}</Button>
    </>}>
      <div className="detail-fields">
        {[current, next].map(({ label, value }) => (
          <div key={label} className="detail-field"><span><small>{label}</small><span className="detail-field-value"><SuppliedText>{value}</SuppliedText></span></span></div>
        ))}
      </div>
      {children}
    </McpDialog>
  );
}
