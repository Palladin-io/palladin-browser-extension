import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../i18n';

/** The popup's entry edit dialog (as for sign-in methods): heading, form body and a Cancel + action footer. */
export function McpDialog({ title, busy, onClose, footer, children }: {
  title: string; busy: boolean; onClose(): void; footer: ReactNode; children: ReactNode;
}): React.JSX.Element {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const close = () => { if (!busy) onClose(); };
  return createPortal(
    <dialog ref={dialog} className="entry-icon-dialog sign-in-method-dialog" aria-label={title} onCancel={event => {
      // A nested icon picker cancels on its own; its event bubbles through the React tree.
      if (event.target !== event.currentTarget) return;
      event.preventDefault(); close();
    }}>
      <div className="entry-icon-picker-heading sign-in-method-dialog-heading">
        <strong>{title}</strong>
        <button type="button" className="toolbar-icon" aria-label={t('icon.close')} disabled={busy} onClick={close}>×</button>
      </div>
      <div className="sign-in-method-form">{children}</div>
      <div className="entry-icon-picker-footer sign-in-method-dialog-footer">{footer}</div>
    </dialog>, document.body);
}
