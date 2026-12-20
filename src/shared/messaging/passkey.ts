import { z } from 'zod';

/**
 * WebAuthn requests intercepted in the page. The page is untrusted: it names only what the
 * WebAuthn API lets it name (rpId, challenge, account, credential IDs). The worker takes the
 * origin from the browser, authorizes the rpId and builds the client data itself.
 */
export const PASSKEY_CHANNEL = 'palladin.passkey.v1' as const;

const base64Url = (maxBytes: number) => z.string().min(2).max(Math.ceil(maxBytes * 4 / 3)).regex(/^[A-Za-z0-9_-]+$/);
const requestId = z.string().regex(/^[a-f0-9]{32}$/);
const credentialId = base64Url(1023);
const challenge = base64Url(1024);

export const passkeyPageRequest = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('create'),
    rp: z.strictObject({ id: z.string().min(1).max(253).optional(), name: z.string().max(256) }),
    user: z.strictObject({ id: base64Url(64), name: z.string().max(256), displayName: z.string().max(256) }),
    challenge,
    algorithms: z.array(z.number().int().safe()).max(32),
    excludeCredentials: z.array(credentialId).max(64),
  }),
  z.strictObject({
    kind: z.literal('get'),
    rpId: z.string().min(1).max(253).optional(),
    challenge,
    allowCredentials: z.array(credentialId).max(64),
    /** Conditional mediation: offered only in the field suggestions, never as a window. */
    conditional: z.boolean(),
  }),
]);
export type PasskeyPageRequest = z.infer<typeof passkeyPageRequest>;

const registration = z.strictObject({
  kind: z.literal('create'),
  id: credentialId,
  clientDataJSON: base64Url(4096),
  attestationObject: base64Url(16384),
  authenticatorData: base64Url(8192),
  publicKey: base64Url(8192),
  publicKeyAlgorithm: z.union([z.literal(-7), z.literal(-49)]),
});
const assertion = z.strictObject({
  kind: z.literal('get'),
  id: credentialId,
  clientDataJSON: base64Url(4096),
  authenticatorData: base64Url(8192),
  signature: base64Url(8192),
  userHandle: base64Url(64).nullable(),
});
export const passkeyCredential = z.discriminatedUnion('kind', [registration, assertion]);
export type PasskeyCredential = z.infer<typeof passkeyCredential>;

/** `fallback` hands the request to the browser's own WebAuthn; `aborted` ends a request a newer one replaced. */
export const passkeyPageResult = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('fallback') }),
  z.strictObject({ status: z.literal('aborted') }),
  z.strictObject({ status: z.literal('credential'), credential: passkeyCredential }),
]);
export type PasskeyPageResult = z.infer<typeof passkeyPageResult>;

export const isPasskeyRequestId = (value: unknown): value is string => requestId.safeParse(value).success;

/** One passkey matching the site's sign-in request. */
export interface PasskeyChoice {
  readonly vaultId: string;
  readonly entryId: string;
  readonly name: string;
  readonly account: string;
  readonly vaultName: string;
  readonly iconDataUrl?: string;
}

const documentId = z.string().regex(/^[a-f0-9]{32}$/);
const opaqueId = z.string().min(1).max(128);
export const passkeyContentCommand = z.discriminatedUnion('type', [
  z.strictObject({ channel: z.literal(PASSKEY_CHANNEL), type: z.literal('begin'), documentId, requestId, request: passkeyPageRequest }),
  z.strictObject({ channel: z.literal(PASSKEY_CHANNEL), type: z.literal('sign'), documentId, requestId, vaultId: opaqueId, entryId: opaqueId }),
  z.strictObject({ channel: z.literal(PASSKEY_CHANNEL), type: z.literal('end'), documentId, requestId }),
  z.strictObject({ channel: z.literal(PASSKEY_CHANNEL), type: z.literal('unlock'), documentId }),
]);
export type PasskeyContentCommand = z.infer<typeof passkeyContentCommand>;

export type PasskeyBeginResult =
  /** `agent`: an armed Agent answers this request; the page waits for the worker's push. */
  | { readonly status: 'fallback' | 'locked' | 'review' | 'agent' }
  | { readonly status: 'choices'; readonly rpId: string; readonly choices: readonly PasskeyChoice[] };
export type PasskeySignResult = { readonly status: 'credential'; readonly credential: PasskeyCredential } | { readonly status: 'failed' };

/** Worker -> isolated world: the outcome of a request settled outside the page (save frame, field suggestion). */
export const passkeySettled = z.strictObject({ channel: z.literal(PASSKEY_CHANNEL), type: z.literal('settled'), requestId, result: passkeyPageResult });
export type PasskeySettled = z.infer<typeof passkeySettled>;
