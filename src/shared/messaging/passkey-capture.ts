/** Commands of the passkey save review in the capture-only extension frame. */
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
  | { readonly status: 'saved'; readonly vaultId: string; readonly entryId: string }
  | { readonly status: 'failed' | 'dismissed' | 'stale' };

export function isPasskeyCaptureCommand(raw: unknown): raw is PasskeyCaptureCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const item = raw as Record<string, unknown>;
  if (item.channel !== PASSKEY_CAPTURE_CHANNEL) return false;
  const keys = Object.keys(item).sort().join();
  if (item.type === 'get' || item.type === 'another-device') return keys === 'channel,type';
  return item.type === 'save' && keys === 'channel,type,vaultId' && typeof item.vaultId === 'string'
    && item.vaultId.length > 0 && item.vaultId.length <= 128;
}
