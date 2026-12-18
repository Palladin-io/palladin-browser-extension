/** Design contract of the on-page passkey surfaces (CVT-362); no worker runtime handles these commands yet. */
export const PASSKEY_CAPTURE_CHANNEL = 'palladin.passkey-capture.v1' as const;

export interface PasskeySaveReview {
  /** The relying party and account named by the site's registration request. */
  readonly rpId: string;
  readonly name: string;
  readonly account: string;
  readonly icon?: string;
  readonly vaults: readonly { readonly id: string; readonly name: string }[];
  readonly defaultVaultId: string;
  /** Set when a passkey for this account already exists; nothing can be saved then. */
  readonly duplicate?: { readonly name: string; readonly vaultName: string };
  /** The account's existing login; its Vault is then the default. */
  readonly login?: { readonly vaultName: string };
}
export type PasskeyCaptureCommand = { readonly channel: typeof PASSKEY_CAPTURE_CHANNEL } & (
  | { readonly type: 'get' }
  | { readonly type: 'save'; readonly vaultId: string }
  | { readonly type: 'another-device' }
);
export type PasskeyCaptureResult =
  | { readonly status: 'passkey'; readonly review: PasskeySaveReview }
  | { readonly status: 'saved' | 'failed' | 'dismissed' };

/** One passkey matching the site's sign-in request. */
export interface PasskeyChoice {
  readonly vaultId: string;
  readonly entryId: string;
  readonly name: string;
  readonly account: string;
  readonly vaultName: string;
  readonly iconDataUrl?: string;
}
