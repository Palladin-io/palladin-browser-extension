import { z } from 'zod';

// The page is an independent trust boundary. Keep this schema aligned with the
// public receiver's palladin.entry-share.v1 fixture; never trust its TS type.
const field = z.strictObject({
  id: z.string().min(1).max(160),
  label: z.string().max(256),
  type: z.enum(['text', 'multiline', 'concealed', 'totp']),
  value: z.string().max(262_144),
});
const nativeTypes: Readonly<Record<string, z.infer<typeof field>['type']>> = {
  'credential.username': 'text', 'credential.password': 'concealed', 'credential.url': 'text',
  'credential.totp': 'totp', 'key.value': 'concealed', 'key.url': 'text',
  'script.source': 'multiline', 'script.interpreter': 'text',
  'creditCard.cardholderName': 'text', 'creditCard.cardNumber': 'concealed',
  'creditCard.cvv': 'concealed', 'creditCard.expiryMonth': 'text',
  'creditCard.expiryYear': 'text', 'creditCard.billingAddress': 'multiline',
  'passkey.credentialId': 'text', 'passkey.rpId': 'text', 'passkey.rpName': 'text', 'passkey.userHandle': 'text',
  'passkey.username': 'text', 'passkey.userDisplayName': 'text', 'passkey.algorithm': 'text',
  'passkey.privateKey': 'concealed', 'passkey.createdAt': 'text', 'passkey.fido2Extensions': 'multiline',
  'bankAccount.iban': 'text', 'bankAccount.accountHolder': 'text', 'bankAccount.bankName': 'text', 'bankAccount.bic': 'text',
  notes: 'multiline', description: 'multiline',
};
export const shareSnapshot = z.strictObject({
  schema: z.literal('palladin.entry-share.v1'),
  title: z.string().min(1).max(512),
  entryType: z.enum(['key', 'credential', 'script', 'creditCard', 'passkey', 'bankAccount']),
  fields: z.array(field).min(1).max(256),
}).refine(value => new Set(value.fields.map(item => item.id)).size === value.fields.length)
  .refine(value => value.fields.every(item => item.id.startsWith('custom:') && item.id.length > 7
    || Object.hasOwn(nativeTypes, item.id) && nativeTypes[item.id] === item.type
      && (item.id === 'notes' || item.id === 'description' || item.id.startsWith(`${value.entryType}.`))))
  // First-party share creation always emits these native fields, including
  // legitimate empty strings. Their absence would otherwise be converted to
  // empty values by the canonical writer and silently truncate the copy.
  .refine(value => {
    const ids = new Set(value.fields.map(item => item.id));
    const required = value.entryType === 'credential' ? ['credential.username', 'credential.password']
      : value.entryType === 'key' ? ['key.value']
        : value.entryType === 'script' ? ['script.source', 'script.interpreter']
          : value.entryType === 'passkey'
            ? ['passkey.credentialId', 'passkey.rpId', 'passkey.username', 'passkey.algorithm', 'passkey.privateKey']
            : value.entryType === 'bankAccount' ? ['bankAccount.iban']
            : ['creditCard.cardholderName', 'creditCard.cardNumber', 'creditCard.expiryMonth', 'creditCard.expiryYear'];
    return required.every(id => ids.has(id));
  });
export type ShareSnapshot = z.infer<typeof shareSnapshot>;

export const SHARE_SAVE_CHANNEL = 'palladin.entry-share.extension-save.v1';
const requestId = z.string().uuid();
export const isSharePageRequestId = (value: unknown): value is string => requestId.safeParse(value).success;
export const sharePageRequest = z.discriminatedUnion('type', [
  // A page names a type added after the first release before offering it: an extension without
  // support for that type rejects the unknown member, so the page falls back to saving on the web.
  z.strictObject({ channel: z.literal(SHARE_SAVE_CHANNEL), type: z.literal('status'), requestId,
    entryType: z.enum(['passkey', 'bankAccount']).optional() }),
  z.strictObject({ channel: z.literal(SHARE_SAVE_CHANNEL), type: z.literal('prepare'), requestId,
    snapshot: shareSnapshot }),
  z.strictObject({ channel: z.literal(SHARE_SAVE_CHANNEL), type: z.literal('reconcile'), requestId }),
]);
export type SharePageRequest = z.infer<typeof sharePageRequest>;
export const sharePageResponse = z.strictObject({
  channel: z.literal(SHARE_SAVE_CHANNEL), type: z.literal('response'), requestId,
  status: z.enum(['unavailable', 'locked', 'ready', 'pending', 'cancelled', 'saved', 'unknown']),
});
export type SharePageResponse = z.infer<typeof sharePageResponse>;

/** Commands of the share-save review in the capture-only extension frame; the capability binds the handoff. */
export const SHARE_SAVE_FRAME_CHANNEL = 'palladin.share-save.frame.v1' as const;
export interface ShareSaveReview {
  readonly title: string;
  readonly entryType: ShareSnapshot['entryType'];
  readonly account?: string;
  readonly vaults: readonly { readonly id: string; readonly name: string }[];
}
export type ShareSaveFrameCommand = { readonly channel: typeof SHARE_SAVE_FRAME_CHANNEL } & (
  | { readonly type: 'get' }
  | { readonly type: 'save'; readonly vaultId: string }
  | { readonly type: 'cancel' }
);
export type ShareSaveFrameResult =
  | { readonly status: 'share'; readonly review: ShareSaveReview }
  | { readonly status: 'saved' | 'failed' | 'dismissed' | 'stale' };
const shareSaveFrameCommand = z.discriminatedUnion('type', [
  z.strictObject({ channel: z.literal(SHARE_SAVE_FRAME_CHANNEL), type: z.literal('get') }),
  z.strictObject({ channel: z.literal(SHARE_SAVE_FRAME_CHANNEL), type: z.literal('save'), vaultId: z.string().uuid() }),
  z.strictObject({ channel: z.literal(SHARE_SAVE_FRAME_CHANNEL), type: z.literal('cancel') }),
]);
export function isShareSaveFrameCommand(raw: unknown): raw is ShareSaveFrameCommand {
  return shareSaveFrameCommand.safeParse(raw).success;
}
