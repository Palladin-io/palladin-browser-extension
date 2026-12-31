import type { CaptureFormDraft } from '../../shared/messaging/capture-draft';
import { SignInMethodsEditor, type MethodDraft } from '../workspace/SignInMethodField';
import { formatOtpauthUri } from '@palladin/crypto';
import { parseCapturedTotp } from '@shared/totp-capture';
import { EntryIconPicker } from '../components/EntryIconPicker';
import { FilterSelect } from '../components/FilterSelect';
import { EntryCreateHeader } from './EntryCreateHeader';
import { ENTRY_TYPE_CHOICES } from './entry-type-picker';
import { PopupIcon } from '../components/PopupIcon';
import { useId, useRef, useState, useLayoutEffect, type RefObject } from "react";

import type {
  ManualCustomFieldInput,
  ManualCustomFieldType,
  ManualEntrySaveInput,
  ManualEntrySaveResult,
} from "../../background/vault/protocol2/service";
import { formatIban, isBic, isIban, normalizeIban } from '@shared/iban';
import { Button } from "../components/Button";
import { useI18n, type Translate } from "../i18n";
import type { VaultClient } from "../vault/client";

export type EntryType = ManualEntrySaveInput["entryType"];
type Interpreter = Extract<ManualEntrySaveInput, { entryType: "script" }>["interpreter"];
interface CustomFieldDraft { id: string; label: string; type: ManualCustomFieldType; value: string }
type SaveStatus = "idle" | "saving" | "saved" | "blocked" | "error";

const INITIAL = {
  label: "",
  username: "",
  password: "",
  url: "",
  value: "",
  source: "",
  interpreter: "bash" as Interpreter,
  cardholderName: "",
  cardNumber: "",
  cvv: "",
  expiryMonth: "",
  expiryYear: "",
  billingAddress: "",
  iban: "",
  accountHolder: "",
  bankName: "",
  bic: "",
  notes: "",
};

export function AddEntryForm({ client, initialType, onSelectMcp, initialEntry, onSave, onSaved, renderError, onBack, captureFormId, onBusyChange, afterCredentialUrl, capturePasswordUpdate, initialCaptureDraft, captureDraftRef, compact, usernameOptions, onUsernameChange }: {
  readonly initialCaptureDraft?: CaptureFormDraft | undefined;
  readonly captureDraftRef?: RefObject<CaptureFormDraft | null>;
  readonly client: VaultClient;
  readonly initialType?: EntryType;
  readonly onSelectMcp?: () => void;
  readonly captureFormId?: string;
  readonly capturePasswordUpdate?: boolean;
  readonly afterCredentialUrl?: React.ReactNode;
  /** Capture review layout: the essential fields first, the rest behind a "More" disclosure. */
  readonly compact?: { readonly slot?: React.ReactNode; readonly open: boolean; readonly onOpenChange: (open: boolean) => void };
  readonly usernameOptions?: readonly { readonly value: string; readonly kind: 'email' | 'nickname' }[];
  readonly onUsernameChange?: (value: string) => void;
  readonly onBusyChange?: (busy: boolean) => void;
  readonly onBack?: (() => void) | undefined;
  readonly initialEntry?: ManualEntrySaveInput;
  readonly onSave?: (entry: ManualEntrySaveInput) => Promise<ManualEntrySaveResult>;
  /** Names the reason of a failed save; without it the form shows its general message. */
  readonly renderError?: (error: unknown) => React.ReactNode;
  readonly onSaved?: (saved: { readonly vaultId?: string; readonly entryId?: string }) => void;
}): React.JSX.Element {
  const { t } = useI18n();
  const editing = !captureFormId && initialEntry !== undefined;
  const compactCapture = !!captureFormId && !!compact && (initialEntry?.entryType === 'credential' && !capturePasswordUpdate
    || initialEntry?.entryType === 'creditCard' || initialEntry?.entryType === 'key' || initialEntry?.entryType === 'bankAccount');
  const [entryType, setEntryType] = useState<EntryType>(initialEntry?.entryType ?? initialType ?? "credential");
  const [draft, setDraft] = useState(() => ({ ...INITIAL, ...initialEntry,
    ...(initialEntry?.entryType === 'bankAccount' ? { iban: formatIban(initialEntry.iban) } : {}), ...initialCaptureDraft?.fields }));
  const [methods, setMethods] = useState<MethodDraft[]>(() => initialCaptureDraft?.methods ?? (initialEntry?.entryType === 'credential' ? [...(initialEntry.signInMethods ?? [])] : []));
  const [customFields, setCustomFields] = useState<CustomFieldDraft[]>(() => initialCaptureDraft?.customFields ?? (initialEntry?.customFields ?? []).map(field => ({ ...field, value: field.type === 'totp' ? formatOtpauthUri(field.value) : field.value })));
  const [presentation, setPresentation] = useState<{ icon?: string; color?: string }>(() => initialCaptureDraft?.presentation ?? ({ ...(initialEntry?.icon ? { icon: initialEntry.icon } : {}), ...(initialEntry?.color ? { color: initialEntry.color } : {}) }));
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [failure, setFailure] = useState<unknown>(null);

  useLayoutEffect(() => { if(captureDraftRef) captureDraftRef.current={fields:Object.fromEntries(Object.keys(INITIAL).map(key=>[key,draft[key as keyof typeof INITIAL]])),customFields,methods,presentation}; },[draft,customFields,methods,presentation,captureDraftRef]);

  useLayoutEffect(()=>()=>{if(captureDraftRef)captureDraftRef.current=null;},[captureDraftRef]);

  function update<K extends keyof typeof INITIAL>(field: K, value: (typeof INITIAL)[K]): void {
    setDraft((current) => ({ ...current, [field]: value }));
    setStatus("idle");
  }

  /** Regroups only while typing or deleting at the end, so correcting a digit in the middle keeps the caret there. */
  function updateIban(value: string): void {
    update('iban', value.startsWith(draft.iban) || draft.iban.startsWith(value) ? formatIban(value) : value);
  }

  function changeType(next: EntryType): void {
    setEntryType(next);
    setDraft(INITIAL);
    setPresentation({});
    setCustomFields([]);
    setMethods([]);
    setStatus("idle");
  }

  async function submit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (status === "saving") return;
    setStatus("saving"); onBusyChange?.(true);
    try {
      const fields: ManualCustomFieldInput[] = customFields.map(field => {
        if (field.type !== 'totp') return { ...field, type: field.type };
        const value = parseCapturedTotp(field.value);
        if (!value) throw new Error('Invalid authenticator configuration');
        return { ...field, type: 'totp', value };
      });
      const result = await (onSave ?? client.saveEntry)({ ...toSaveInput(entryType, draft, fields),
        ...(entryType === 'credential' && methods.length ? { signInMethods: methods.map(method => ({ ...method, entry: null })) } : {}), ...presentation });
      if (result.status === "blocked") {
        setStatus("blocked");
        return;
      }
      setDraft(INITIAL);
      setPresentation({});
      setCustomFields([]);
      setMethods([]);
      setStatus("saved");
      onSaved?.(result);
    } catch (error) {
      setFailure(error);
      setStatus("error");
    } finally { onBusyChange?.(false); }
  }

  const moreToggle = compact ? <Button variant="subtle" data-capture-more aria-expanded={compact.open}
    onClick={() => compact.onOpenChange(!compact.open)}>{t('captureReview.more')}<PopupIcon name="chevron" /></Button> : null;
  const nameField = <EntryField label={t("entry.label")} value={draft.label} onChange={(value) => update("label", value)} required autoComplete="off" />;
  const ibanField = <EntryField label={t('bank.iban')} value={draft.iban} onChange={updateIban} required autoComplete="off" maxLength={64}
    invalid={draft.iban && !isIban(normalizeIban(draft.iban)) ? t('bank.ibanInvalid') : ''} />;
  const compactFields = !compactCapture ? null : entryType === 'bankAccount' ? <>{nameField}{ibanField}</> : entryType === 'key'
    ? <EntryField revealable label={t('entry.value')} value={draft.value} onChange={(value) => update('value', value)} required maxLength={16_384} autoComplete="off" type="password" />
    : entryType === 'credential'
      ? <EntryField revealable label={t('entry.password')} value={draft.password} onChange={(value) => update('password', value)} required={methods.length === 0} autoComplete="off" type="password" maxLength={4096} />
      : <>
        <EntryField label={t('card.cardholder')} value={draft.cardholderName} onChange={(value) => update('cardholderName', value)} required autoComplete="off" />
        <div className="capture-card-row">
          <EntryField label={t('card.expiry')} value={expiryText(draft.expiryMonth, draft.expiryYear)}
            onChange={(value) => { const expiry = parseExpiry(value); update('expiryMonth', expiry.month); update('expiryYear', expiry.year); }}
            required autoComplete="off" inputMode="numeric" pattern="(0[1-9]|1[0-2])/[0-9]{4}" maxLength={7} placeholder={t('card.expiryPlaceholder')} />
          <EntryField revealable label={t('card.cvv')} value={draft.cvv} onChange={(value) => update('cvv', value)} autoComplete="off" type="password" inputMode="numeric" pattern="[0-9]{3,4}" maxLength={4} />
          {compact?.slot ? null : moreToggle}
        </div>
      </>;
  return (
    <form id={captureFormId} className={`entry-form${captureFormId ? " entry-form--capture" : ""}`} onSubmit={(event) => void submit(event)}>
      {!captureFormId ? <EntryCreateHeader type={entryType} mcp={onSelectMcp !== undefined} editing={editing} disabled={status === 'saving'} backDisabled={status === 'saving'}
        onBack={onBack} onTypeChange={value => value === 'mcp' ? onSelectMcp?.() : changeType(value)} /> : null}
      <div className="entry-create-scroll"><div className="entry-create-fields">
      {compactCapture ? <>
        {compactFields}
        {compact?.slot || entryType !== 'creditCard' ? <div className="capture-compact-row">{compact?.slot}{moreToggle}</div> : null}
      </> : null}
      <div className={compactCapture ? 'capture-more-panel' : 'capture-more-contents'} data-open={compactCapture ? compact?.open : undefined} inert={compactCapture && !compact?.open}><div>
      <div className="entry-create-name">
      {!captureFormId ? <EntryIconPicker value={presentation} onChange={setPresentation} disabled={status === "saving"} type={ENTRY_TYPE_CHOICES[entryType].code} /> : null}
      {compactCapture && entryType === 'bankAccount' ? null : nameField}
      </div>

      {entryType === "credential" ? <>
        <div className="entry-create-credentials">
        {usernameOptions ? <div className="capture-username-choice">
          <span className="field-label">{t("entry.username")}</span>
          <FilterSelect floating aria-label={t("entry.username")} value={draft.username} onValueChange={(value: string) => { update("username", value); onUsernameChange?.(value); }}>
            {usernameOptions.map(option => <option key={option.value} value={option.value}>{t("captureReview.usernameOption", { value: option.value, kind: t(option.kind === "email" ? "captureToast.email" : "captureToast.nickname") })}</option>)}
          </FilterSelect>
        </div> : <EntryField label={t("entry.username")} value={draft.username} onChange={(value) => update("username", value)} autoComplete={captureFormId || editing ? "off" : "username"} maxLength={512} />}
        {compactCapture ? null : <EntryField revealable={editing} label={t(capturePasswordUpdate ? "captureReview.newPassword" : "entry.password")} value={draft.password} onChange={(value) => update("password", value)} required={methods.length === 0} autoComplete={captureFormId || editing ? "off" : "new-password"} type="password" maxLength={4096} />}
        </div>
        <EntryField label={t("entry.url")} value={draft.url} onChange={(value) => update("url", value)} autoComplete={captureFormId || editing ? "off" : "url"} type="url" maxLength={2048} placeholder="https://example.com" />
        {afterCredentialUrl}
      </> : null}

      {entryType === "key" && !compactCapture ? (
        initialEntry ? <EntryField revealable={editing} multiline={editing && initialEntry.entryType === 'key' && hasLineBreak(initialEntry.value)} label={t("entry.value")} value={draft.value} onChange={(value) => update("value", value)} required maxLength={16_384} autoComplete="off" type="password" /> : <EntryTextArea label={t("entry.value")} value={draft.value} onChange={(value) => update("value", value)} required maxLength={16_384} monospace />
      ) : null}

      {entryType === "script" ? <>
        <div className="capture-username-choice">
          <span className="field-label">{t("entry.interpreter")}</span>
          <FilterSelect floating aria-label={t("entry.interpreter")} value={draft.interpreter} onValueChange={(value: string) => update("interpreter", value as typeof draft.interpreter)}>
            <option value="bash">Bash</option>
            <option value="sh">Shell</option>
            <option value="node">Node.js</option>
            <option value="python">Python</option>
          </FilterSelect>
        </div>
        <EntryTextArea label={t("entry.source")} value={draft.source} onChange={(value) => update("source", value)} required maxLength={65_536} monospace />
      </> : null}

      {entryType === "creditCard" ? <>
        {compactCapture ? null : <EntryField label={t("card.cardholder")} value={draft.cardholderName} onChange={(value) => update("cardholderName", value)} required autoComplete={captureFormId ? "off" : "cc-name"} />}
        <EntryField revealable={!!captureFormId || editing} label={t("card.number")} value={draft.cardNumber} onChange={(value) => update("cardNumber", value)} required autoComplete={initialEntry ? "off" : "cc-number"} type={initialEntry ? "password" : "text"} inputMode="numeric" pattern="[0-9 \-]{8,32}" maxLength={32} />
        {!captureFormId ? <EntryField revealable={editing} label={t("card.cvv")} value={draft.cvv} onChange={(value) => update("cvv", value)} autoComplete="off" type="password" inputMode="numeric" pattern="[0-9]{3,4}" maxLength={4} /> : null}
        {compactCapture ? null : <div className="entry-form-expiry">
          <EntryField label={t("card.expiryMonth")} value={draft.expiryMonth} onChange={(value) => update("expiryMonth", value)} required autoComplete={captureFormId ? "off" : "cc-exp-month"} inputMode="numeric" pattern="(0[1-9]|1[0-2])" placeholder={t("card.expiryMonthPlaceholder")} />
          <EntryField label={t("card.expiryYear")} value={draft.expiryYear} onChange={(value) => update("expiryYear", value)} required autoComplete={captureFormId ? "off" : "cc-exp-year"} inputMode="numeric" pattern="[0-9]{4}" placeholder={t("card.expiryYearPlaceholder")} />
        </div>}
        {captureFormId && !compactCapture ? <>
        <EntryField revealable={!!captureFormId} label={t("card.cvv")} value={draft.cvv} onChange={(value) => update("cvv", value)} autoComplete="off" type="password" inputMode="numeric" pattern="[0-9]{3,4}" maxLength={4} />
          {initialEntry?.entryType === "creditCard" && initialEntry.cvv ? <p className="capture-field-hint">{t("captureReview.capturedCvv")}</p> : null}
        </> : null}
        {!captureFormId ? <EntryTextArea label={t("card.billingAddress")} value={draft.billingAddress} onChange={(value) => update("billingAddress", value)} maxLength={2048} autoComplete="billing street-address" /> : null}
      </> : null}

      {entryType === "bankAccount" ? <>
        {compactCapture ? null : ibanField}
        <EntryField label={t("bank.holder")} value={draft.accountHolder} onChange={(value) => update("accountHolder", value)} autoComplete="off" />
        <EntryField label={t("bank.name")} value={draft.bankName} onChange={(value) => update("bankName", value)} autoComplete="off" />
        <EntryField label={t("bank.bic")} value={draft.bic} onChange={(value) => update("bic", value.replace(/\s/g, '').toUpperCase())} autoComplete="off" maxLength={16}
          invalid={draft.bic && !isBic(draft.bic) ? t('bank.bicInvalid') : ''} />
      </> : null}

      {captureFormId ? <><details><summary>{t('captureReview.details')}</summary>
        {entryType === 'creditCard' ? <EntryTextArea label={t('card.billingAddress')} value={draft.billingAddress} onChange={value => update('billingAddress', value)} maxLength={2048} autoComplete="billing street-address" /> : null}
        <EntryTextArea label={t('entry.notes')} value={draft.notes} onChange={value => update('notes', value)} maxLength={4096} />
      </details><details className="capture-custom-fields"><summary>{t('entry.customFields')}</summary><CustomFieldsEditor floating fields={customFields} onChange={setCustomFields} /></details></> : <>
        <EntryTextArea label={t('entry.notes')} value={draft.notes} onChange={value => update('notes', value)} maxLength={4096} />
        <CustomFieldsEditor revealable={editing} fields={customFields} onChange={setCustomFields} />
      </>}
      {!captureFormId && entryType === 'credential' ? <SignInMethodsEditor methods={methods} disabled={status === 'saving'} onSave={async (id, value) => {
        setMethods(current => value === null ? current.filter(method => method.id !== id)
          : id === null ? [...current, { id: `custom:${crypto.randomUUID()}`, ...value }]
          : current.map(method => method.id === id ? { id, ...value } : method));
      }} /> : null}
      </div></div>
      </div></div>
      {!captureFormId ? <div className="entry-create-footer">
      {onBack ? <Button variant="secondary" disabled={status === 'saving'} onClick={onBack}>{t('common.cancel')}</Button> : null}
      <Button type="submit" loading={status === "saving"} disabled={status === "saving"}>
        {t("entry.save")}
      </Button>
      </div> : null}
      {status === 'error' && renderError ? renderError(failure) : <p className="entry-form-status" role="status">{statusMessage(status, t)}</p>}
    </form>
  );
}

function toSaveInput(
  entryType: EntryType,
  draft: typeof INITIAL,
  customFields: readonly ManualCustomFieldInput[],
): ManualEntrySaveInput {
  const common = {
    label: draft.label,
    ...(draft.notes ? { notes: draft.notes } : {}),
    ...(customFields.length > 0 ? { customFields } : {}),
  };
  switch (entryType) {
    case "credential":
      return { entryType, ...common, username: draft.username, password: draft.password, ...(draft.url ? { url: draft.url } : {}) };
    case "key":
      return { entryType, ...common, value: draft.value };
    case "script":
      return { entryType, ...common, source: draft.source, interpreter: draft.interpreter };
    case "bankAccount":
      return {
        entryType, ...common, iban: normalizeIban(draft.iban),
        ...(draft.accountHolder.trim() ? { accountHolder: draft.accountHolder.trim() } : {}),
        ...(draft.bankName.trim() ? { bankName: draft.bankName.trim() } : {}),
        ...(draft.bic ? { bic: draft.bic } : {}),
      };
    case "creditCard":
      return {
        entryType,
        ...common,
        cardholderName: draft.cardholderName,
        cardNumber: draft.cardNumber,
        ...(draft.cvv.trim() ? { cvv: draft.cvv.trim() } : {}),
        expiryMonth: draft.expiryMonth,
        expiryYear: draft.expiryYear,
        ...(draft.billingAddress ? { billingAddress: draft.billingAddress } : {}),
      };
  }
}

function CustomFieldsEditor({
  fields,
  onChange,
  floating,
  revealable,
}: {
  readonly fields: readonly CustomFieldDraft[];
  readonly floating?: boolean;
  /** Lets the member read a stored hidden value without changing its type. */
  readonly revealable?: boolean;
  onChange(next: CustomFieldDraft[]): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const [focusId, setFocusId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const isHidden = (field: CustomFieldDraft): boolean => isSecret(field) && !revealed.has(field.id);
  const toggle = (id: string): void => setRevealed(ids => new Set(ids.has(id) ? [...ids].filter(other => other !== id) : [...ids, id]));
  // Decided once: a single-line input would drop the line breaks of a stored key on the first edit.
  const [multilineIds] = useState(() => new Set(fields.filter(field => field.type === 'concealed' && hasLineBreak(field.value)).map(field => field.id)));

  function update(id: string, patch: Partial<CustomFieldDraft>): void {
    onChange(fields.map((field) => field.id === id ? { ...field, ...patch } : field));
  }

  function add(): void {
    if (fields.length >= 20) return;
    const id = `custom:${crypto.randomUUID()}`;
    if (floating) setFocusId(id);
    onChange([...fields, {
      id,
      label: "",
      type: "text",
      value: "",
    }]);
  }

  function move(from: number, to: number): void {
    if (from === to || to < 0 || to >= fields.length) return;
    const next = [...fields];
    const [field] = next.splice(from, 1);
    if (field === undefined) return;
    next.splice(to, 0, field);
    onChange(next);
  }

  return (
    <section className="entry-custom-fields" aria-labelledby="entry-custom-fields-title">
      {!floating ? <div className="entry-custom-fields-header">
        <h3 id="entry-custom-fields-title">{t("entry.customFields")}</h3>
        <button type="button" className="entry-custom-add" onClick={add} disabled={fields.length >= 20}>
          {t("entry.customAdd")}
        </button>
      </div> : null}
      {fields.map((field, index) => (
        <div className="entry-custom-field" key={field.id}>
          <div className="entry-custom-field-head">
            <FilterSelect floating={!!floating}
              value={field.type}
              aria-label={t("entry.customTypeNumber", { number: index + 1 })}
              onValueChange={(value) => update(field.id, { type: value as ManualCustomFieldType })}
            >
              <option value="text">{t("entry.customText")}</option>
              <option value="multiline">{t("entry.customMultiline")}</option>
              <option value="concealed">{t("entry.customConcealed")}</option>
              <option value="totp">{t(floating ? "captureReview.customTotp" : "field.totp")}</option>
            </FilterSelect>
            <div className="entry-custom-order">
              <button
                type="button"
                aria-label={t("entry.customMoveUpNumber", { number: index + 1 })}
                onClick={() => move(index, index - 1)}
                disabled={index === 0}
              >
                <ReorderIcon direction="up" />
              </button>
              <button
                type="button"
                aria-label={t("entry.customMoveDownNumber", { number: index + 1 })}
                onClick={() => move(index, index + 1)}
                disabled={index === fields.length - 1}
              >
                <ReorderIcon direction="down" />
              </button>
            </div>
            <button
              type="button"
              className="entry-custom-remove"
              aria-label={t("entry.customRemoveNumber", { number: index + 1 })}
              onClick={() => onChange(fields.filter((candidate) => candidate.id !== field.id))}
            >
              ×
            </button>
          </div>
          <input
            className="field-input"
            ref={element => { if (element && field.id === focusId) { element.focus(); setFocusId(null); } }}
            value={field.label}
            onChange={(event) => update(field.id, { label: event.target.value })}
            aria-label={t("entry.customLabelNumber", { number: index + 1 })}
            placeholder={t("entry.customLabel")}
            maxLength={80}
            required
            autoComplete="off"
          />
          <RevealField label={t("entry.customValueNumber", { number: index + 1 })} enabled={!!revealable && isSecret(field)}
            revealed={revealed.has(field.id)} onToggle={() => toggle(field.id)}>
            {field.type === "multiline" || (field.type === "concealed" && multilineIds.has(field.id)) ? (
              <textarea
                className={`field-input entry-form-textarea${isHidden(field) ? " entry-form-textarea--concealed" : ""}`}
                value={field.value}
                onChange={(event) => update(field.id, { value: event.target.value })}
                aria-label={t("entry.customValueNumber", { number: index + 1 })}
                placeholder={t("entry.customValue")}
                maxLength={16_384}
                autoComplete="off"
              />
            ) : (
              <input
                className="field-input"
                type={isHidden(field) ? "password" : "text"}
                value={field.value}
                onChange={(event) => update(field.id, { value: event.target.value })}
                aria-label={t("entry.customValueNumber", { number: index + 1 })}
                placeholder={t(floating && field.type === "totp" ? "captureReview.totpSetup" : "entry.customValue")}
                maxLength={16_384}
                autoComplete="off"
              />
            )}
          </RevealField>
          {floating && field.type === "totp" ? <p className="capture-field-hint">{t("captureReview.totpHint")}</p> : null}
        </div>
      ))}
      {floating ? <button type="button" className="entry-custom-add" onClick={add} disabled={fields.length >= 20}>{t("entry.customAdd")}</button> : null}
    </section>
  );
}

function ReorderIcon({ direction }: { readonly direction: "up" | "down" }): React.JSX.Element {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
      <path
        d={direction === "up" ? "M6 12l4-4 4 4" : "M6 8l4 4 4-4"}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// An empty `title` on required fields keeps the browser's own "Please fill out this field" hover hint away.
interface EntryFieldProps {
  readonly revealable?: boolean;
  /** Keeps the line breaks of a hidden value, such as a private key. */
  readonly multiline?: boolean;
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly required?: boolean;
  readonly autoComplete: string;
  readonly type?: "text" | "password" | "url";
  readonly inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
  readonly pattern?: string;
  readonly placeholder?: string;
  readonly maxLength?: number;
  /** Why the value cannot be saved; empty when it can. The browser blocks the submit and points at this field. */
  readonly invalid?: string;
}

export function EntryField(props: EntryFieldProps): React.JSX.Element {
  const id = useId();
  const [revealed, setRevealed] = useState(false);
  const control = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  useLayoutEffect(() => { control.current?.setCustomValidity(props.invalid ?? ''); }, [props.invalid]);
  const input = props.multiline ? <textarea
    ref={control} id={id} className={`field-input entry-form-textarea entry-form-textarea--code${revealed ? '' : ' entry-form-textarea--concealed'}`}
    maxLength={props.maxLength} value={props.value} onChange={event => props.onChange(event.target.value)} required={props.required} title=""
    autoComplete={props.autoComplete} spellCheck={false}
  /> : <input
    ref={control} id={id} className="field-input" type={props.revealable && revealed ? 'text' : props.type ?? 'text'}
    maxLength={props.maxLength ?? 256} value={props.value}
    onChange={event => props.onChange(event.target.value)} required={props.required} title=""
    autoComplete={props.autoComplete} inputMode={props.inputMode} pattern={props.pattern} placeholder={props.placeholder}
  />;
  return <label htmlFor={id}>
    <span className="field-label">{props.label}</span>
    <RevealField label={props.label} enabled={!!props.revealable} revealed={revealed} onToggle={() => setRevealed(value => !value)}>{input}</RevealField>
  </label>;
}

/** A hidden value with the eye button that shows it. */
function RevealField({ label, enabled, revealed, onToggle, children }: {
  readonly label: string; readonly enabled: boolean; readonly revealed: boolean; readonly onToggle: () => void; readonly children: React.ReactNode;
}): React.JSX.Element {
  const { t } = useI18n();
  if (!enabled) return <>{children}</>;
  return <span className="entry-reveal-field">{children}<button type="button" className="toolbar-icon"
    aria-label={`${t(revealed ? 'field.hide' : 'field.show')} ${label}`} aria-pressed={revealed}
    onClick={onToggle}><PopupIcon name={revealed ? 'eye-off' : 'eye'} /></button></span>;
}

export function EntryTextArea(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly required?: boolean;
  readonly maxLength: number;
  readonly autoComplete?: string;
  readonly monospace?: boolean;
}): React.JSX.Element {
  return (
    <label>
      <span className="field-label">{props.label}</span>
      <textarea
        className={`field-input entry-form-textarea${props.monospace ? " entry-form-textarea--code" : ""}`}
        value={props.value}
        onChange={(event) => props.onChange(event.target.value)}
        required={props.required}
        maxLength={props.maxLength}
        title=""
        autoComplete={props.autoComplete ?? "off"}
      />
    </label>
  );
}

const isSecret = (field: CustomFieldDraft): boolean => field.type === "concealed" || field.type === "totp";
const hasLineBreak = (value: string): boolean => /[\r\n]/.test(value);

function statusMessage(status: SaveStatus, t: Translate): string {
  if (status === "saved") return t("entry.saved");
  if (status === "blocked") return t("entry.blocked");
  if (status === "error") return t("entry.error");
  return "";
}

function expiryText(month: string, year: string): string {
  return year ? `${month}/${year}` : month;
}

/** Accepts "MM/YYYY" or the same digits typed without the separator. */
function parseExpiry(value: string): { month: string; year: string } {
  const digits = value.replace(/[^0-9/]/g, '');
  const [month = '', year = ''] = digits.includes('/') ? digits.split('/') : [digits.slice(0, 2), digits.slice(2)];
  return { month: month.slice(0, 2), year: year.slice(0, 4) };
}
