import type { SecretCandidate } from '@shared/messaging/secret-capture';
import { isRegisteredIban, normalizeIban } from '@shared/iban';
import { normalizedControlLabels } from './control-labels';
import { isFillable } from './credential-form-analysis';
import { hasPaymentAutocomplete } from './form-semantics';
import { composedForm, queryOpenElements } from './open-dom';

const HOLDER = /\b(?:account (?:holder|owner)|holder name|beneficiary|kontoinhaber(?:in)?|titulaire|titular|intestatario)\b|właściciel|wlasciciel|posiadacz/;
const MAXIMUM_TYPED_LENGTH = 64;

function isTextInput(input: HTMLInputElement): boolean {
  return (input.type === 'text' || input.type === 'tel') && isFillable(input) && !hasPaymentAutocomplete(input);
}

/** A usable text field whose own name or label says IBAN. */
export function isIbanField(input: HTMLInputElement): boolean {
  return isTextInput(input) && normalizedControlLabels(input).some(label => /\biban\b/.test(label));
}

export function discoverIbanFields(doc: Document): HTMLInputElement[] {
  return queryOpenElements<HTMLInputElement>(doc, 'input').filter(isIbanField);
}

/** Whether the field already holds something that starts like an IBAN; the caller then waits for the full number. */
export function startsLikeIban(value: string): boolean {
  return value.length <= MAXIMUM_TYPED_LENGTH && /^[A-Z]{2}\d{2}/.test(normalizeIban(value));
}

/** Reads one field the user has just typed into. A complete number with a valid checksum needs no label. */
export function typedBankAccount(input: HTMLInputElement): Extract<SecretCandidate, { kind: 'bankAccount' }> | null {
  if (!input.isConnected || !isTextInput(input) || input.value.length > MAXIMUM_TYPED_LENGTH) return null;
  const iban = normalizeIban(input.value);
  if (!isRegisteredIban(iban)) return null;
  const form = composedForm(input);
  const holders = form === null ? [] : queryOpenElements<HTMLInputElement>(form, 'input').filter(other => other !== input
    && isTextInput(other) && normalizedControlLabels(other).some(label => HOLDER.test(label)));
  const accountHolder = holders.length === 1 ? holders[0]!.value.trim() : '';
  return { kind: 'bankAccount', iban,
    ...(accountHolder && accountHolder.length <= 256 && !/[\u0000-\u001f\u007f]/.test(accountHolder) ? { accountHolder } : {}) };
}

/** The popup names no field, so the target must be unambiguous: the focused empty IBAN field, or the only one. */
export function untargetedIbanField(doc: Document): HTMLInputElement | null {
  const empty = discoverIbanFields(doc).filter(input => input.value === '');
  return empty.find(input => input === doc.activeElement) ?? (empty.length === 1 ? empty[0]! : null);
}
