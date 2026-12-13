import type { InputHTMLAttributes } from "react";
import { useId, useState } from "react";
import { useI18n } from "../i18n";
import { PopupIcon } from "./PopupIcon";

/**
 * Labelled text input with a self-collapsing inline error below it, mirroring
 * the web panel `FormInput` + `FeedbackSlot` density. Password inputs get a
 * show/hide control.
 */
export interface FormInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "className"> {
  label: string;
  /** Inline validation/error text; the row is invisible (but present) when empty. */
  error?: string;
}

export function FormInput({ label, error, id, type, ...props }: FormInputProps): React.JSX.Element {
  const generatedId = useId();
  const { t } = useI18n();
  const [revealed, setRevealed] = useState(false);
  const inputId = id ?? generatedId;
  const hasError = Boolean(error);
  const password = type === "password";
  const input = (
    <input
      id={inputId}
      type={password && revealed ? "text" : type}
      {...(password ? { spellCheck: false, autoCorrect: "off", autoCapitalize: "off" } : {})}
      className={`field-input${hasError ? " field-input--error" : ""}`}
      aria-invalid={hasError || undefined}
      {...props}
    />
  );
  return (
    <div>
      <label htmlFor={inputId} className="field-label">
        {label}
      </label>
      {password ? (
        <span className="entry-reveal-field">
          {input}
          <button
            type="button"
            className="toolbar-icon"
            aria-label={`${t(revealed ? "field.hide" : "field.show")} ${label}`}
            aria-pressed={revealed}
            disabled={props.disabled}
            onClick={() => setRevealed((value) => !value)}
          >
            <PopupIcon name={revealed ? "eye-off" : "eye"} />
          </button>
        </span>
      ) : input}
      {hasError ? <p className="field-feedback" role="alert">{error}</p> : null}
    </div>
  );
}
