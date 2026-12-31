/** Turns a stored Entry into the values of the edit form and an edited form back into the next Entry. No I/O and no crypto. */
import type { currentVaultPlaintext } from '@palladin/crypto';
import { normalizeIban } from '@shared/iban';
import { validEntryPresentation } from '@shared/entry-icons';
import { mutateSignInMethod, readSignInMethods, sameSignInAccount } from '@shared/signin/binding';
import { capturedTotpIdentity } from '@shared/totp-capture';
import { bankAccountMemberSecret } from './bank-account';
import { isManualCustomFields, isManualEntrySaveInput } from './commands';
import { credentialAddress, type ManualCustomFieldInput, type ManualEntrySaveInput } from './protocol2/service';

type MemberSecret = currentVaultPlaintext.MemberSecretV1;
type CustomField = MemberSecret['content']['customFields'][number];
type AgentFieldAccess = MemberSecret['agentFieldAccess'];

const MAX_CUSTOM_FIELDS = 20;

export interface EntryEdit {
  readonly next: MemberSecret;
  /** Undefined keeps the icon, null returns to the automatic one, a string is a glyph or `public-asset:<id>`. */
  readonly icon: string | null | undefined;
}

/** Null when the form cannot hold the Entry: a passkey, an MCP server or a value over the form's limits. */
export function entryEditInput(secret: MemberSecret): ManualEntrySaveInput | null {
  const content = contentInput(secret);
  if (content === null) return null;
  const customFields = shownCustomFields(secret);
  const input = {
    label: secret.memberLabel, ...shownPresentation(secret), ...content,
    ...(secret.content.notes ? { notes: secret.content.notes } : {}),
    ...(customFields.length ? { customFields } : {}),
  };
  return isManualEntrySaveInput(input) ? input : null;
}

/** Everything the form does not show, and every value the member left alone, stays exactly as stored. */
export function applyEntryEdit(previous: MemberSecret, input: ManualEntrySaveInput): EntryEdit | null {
  const shown = entryEditInput(previous);
  if (shown === null || shown.entryType !== input.entryType) return null;
  const before = shown as unknown as Record<string, unknown>;
  const after = input as unknown as Record<string, unknown>;
  const changed = (key: string) => (after[key] ?? '') !== (before[key] ?? '');
  const optional = (key: string, stored: string | null) => changed(key) ? String(after[key] ?? '').trim() || null : stored;
  const required = (key: string, stored: string) => changed(key) ? String(after[key]).trim() : stored;

  const label = required('label', previous.memberLabel);
  const { customFields, agentFieldAccess } = editedCustomFields(previous, shown.customFields ?? [], input.customFields ?? []);
  const common = {
    memberLabel: label,
    agentLabel: previous.agentLabel === previous.memberLabel ? label : previous.agentLabel,
    color: changed('color') ? input.color ?? null : previous.color,
    agentFieldAccess,
  };
  const shared = { notes: optional('notes', previous.content.notes), customFields };
  const edited = (): MemberSecret | null => {
    if (previous.entryType === 'credential' && input.entryType === 'credential') {
      const { content } = previous;
      return editedSignInMethods({ ...previous, ...common, content: {
        ...content, ...shared, username: required('username', content.username), password: input.password,
        ...(changed('url') ? credentialAddress(input.url) : {}),
      } }, input);
    }
    if (previous.entryType === 'key' && input.entryType === 'key') {
      return { ...previous, ...common, content: { ...previous.content, ...shared, value: input.value } };
    }
    if (previous.entryType === 'script' && input.entryType === 'script') {
      return { ...previous, ...common, content: { ...previous.content, ...shared, source: input.source, interpreter: input.interpreter } };
    }
    if (previous.entryType === 'creditCard' && input.entryType === 'creditCard') {
      const { cvv: storedCvv, ...content } = previous.content;
      const { 'creditCard.cvv': cvvAccess = 'never', ...access } = agentFieldAccess;
      const cvv = optional('cvv', storedCvv ?? null);
      return { ...previous, ...common, agentFieldAccess: { ...access, ...(cvv ? { 'creditCard.cvv': cvvAccess } : {}) }, content: {
        ...content, ...shared, ...(cvv ? { cvv } : {}),
        cardholderName: required('cardholderName', content.cardholderName),
        cardNumber: changed('cardNumber') ? input.cardNumber.replace(/[ -]/g, '') : content.cardNumber,
        expiryMonth: input.expiryMonth, expiryYear: input.expiryYear, billingAddress: optional('billingAddress', content.billingAddress),
      } };
    }
    if (previous.entryType === 'bankAccount' && input.entryType === 'bankAccount') {
      const { content } = previous;
      return bankAccountMemberSecret({ ...previous, ...common, content: {
        ...content, ...shared, iban: normalizeIban(input.iban), accountHolder: optional('accountHolder', content.accountHolder),
        bankName: optional('bankName', content.bankName), bic: optional('bic', content.bic)?.toUpperCase() ?? null,
      } });
    }
    return null;
  };
  const next = edited();
  return next && { next, icon: changed('icon') ? input.icon ?? null : undefined };
}

function contentInput(secret: MemberSecret): object | null {
  const text = (values: Record<string, string | null | undefined>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value));
  switch (secret.entryType) {
    case 'credential': {
      const { username, password, url, urlDomain } = secret.content;
      const methods = readSignInMethods(secret).map(({ id, binding, agentVisible }) =>
        ({ id, provider: binding.provider, account: binding.account, entry: null, agentVisible }));
      return { entryType: 'credential', username, password, ...text({ url: url || (urlDomain && `https://${urlDomain}`) }),
        ...(methods.length ? { signInMethods: methods } : {}) };
    }
    case 'key': return { entryType: 'key', value: secret.content.value };
    case 'script': return { entryType: 'script', source: secret.content.source, interpreter: secret.content.interpreter };
    case 'creditCard': {
      const { cardholderName, cardNumber, cvv, expiryMonth, expiryYear, billingAddress } = secret.content;
      return { entryType: 'creditCard', cardholderName, cardNumber, expiryMonth, expiryYear, ...text({ cvv, billingAddress }) };
    }
    case 'bankAccount': {
      const { iban, accountHolder, bankName, bic } = secret.content;
      return { entryType: 'bankAccount', iban, ...text({ accountHolder, bankName, bic }) };
    }
    default: return null;
  }
}

function shownPresentation({ icon, color }: MemberSecret): { icon?: string; color?: string } {
  const name = icon?.kind === 'glyph' ? icon.value : icon?.kind === 'publicAsset' ? `public-asset:${icon.assetId}` : null;
  return {
    ...(name && validEntryPresentation({ icon: name }) ? { icon: name } : {}),
    ...(color && validEntryPresentation({ color }) ? { color } : {}),
  };
}

/** The fields the form can edit. Others, such as an unknown type or one over a limit, are kept unseen. */
function shownCustomFields(secret: MemberSecret): ManualCustomFieldInput[] {
  return secret.content.customFields.map(formField).filter(field => isManualCustomFields([field])).slice(0, MAX_CUSTOM_FIELDS) as ManualCustomFieldInput[];
}

/** A stored authenticator names a missing issuer or account with null; the form leaves it out. */
function formField(field: CustomField): CustomField {
  if (field.type !== 'totp' || typeof field.value !== 'object' || field.value === null) return field;
  return { ...field, value: Object.fromEntries(Object.entries(field.value).filter(([, value]) => value !== null)) };
}

function editedCustomFields(
  previous: MemberSecret, shown: readonly ManualCustomFieldInput[], input: readonly ManualCustomFieldInput[],
): { customFields: CustomField[]; agentFieldAccess: AgentFieldAccess } {
  const shownIds = new Set(shown.map(field => field.id));
  const stored = new Map(previous.content.customFields.map(field => [field.id, field]));
  if (input.some(field => stored.has(field.id) && !shownIds.has(field.id))) throw new Error('Duplicate custom field ID');
  const edited = input.map((field): CustomField => {
    const old = stored.get(field.id);
    const next = { ...field, label: old?.label === field.label ? old.label : field.label.trim().normalize('NFC') };
    return old && sameValue(formField(old) as ManualCustomFieldInput, field) ? { ...old, label: next.label } : next;
  });
  // Hidden fields keep their places, so an edit does not reorder what the member cannot see.
  const customFields = [
    ...previous.content.customFields.flatMap(field => shownIds.has(field.id) ? edited.splice(0, 1) : [field]),
    ...edited,
  ];
  const access = Object.entries(previous.agentFieldAccess).filter(([id]) => !stored.has(id));
  return { customFields, agentFieldAccess: {
    ...Object.fromEntries(access),
    ...Object.fromEntries(customFields.map(field => {
      const old = stored.get(field.id);
      // An access given to a plain value does not carry over to an authenticator, or back.
      const kept = old && (old.type === 'totp') === (field.type === 'totp');
      return [field.id, kept ? previous.agentFieldAccess[field.id] ?? 'never' : 'never'];
    })),
  } };
}

function sameValue(left: ManualCustomFieldInput, right: ManualCustomFieldInput): boolean {
  if (left.type === 'totp' && right.type === 'totp') return capturedTotpIdentity(left.value) === capturedTotpIdentity(right.value);
  return left.type === right.type && left.value === right.value;
}

function editedSignInMethods(secret: MemberSecret, input: Extract<ManualEntrySaveInput, { entryType: 'credential' }>): MemberSecret {
  const methods = input.signInMethods ?? [];
  const stored = readSignInMethods(secret);
  let next = secret;
  for (const { id } of stored) if (!methods.some(method => method.id === id)) next = mutateSignInMethod(next, id, null, '');
  for (const { id, provider, account, agentVisible } of methods) {
    const old = stored.find(method => method.id === id);
    const same = old !== undefined && old.binding.provider === provider && sameSignInAccount(old.binding.account, account);
    if (same && old.agentVisible === agentVisible && old.binding.account === account) continue;
    // The form cannot name a provider Entry, so a link survives only an unchanged provider and account.
    next = mutateSignInMethod(next, old ? id : null, { provider, account, entry: same ? old.binding.entry : null },
      'Sign-in method', agentVisible, () => id.slice('custom:'.length));
  }
  return next;
}
