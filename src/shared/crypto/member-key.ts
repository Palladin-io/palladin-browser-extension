import {
  deriveRecipientPublicKey,
  KEY_WRAPPER_SUITE,
  openVaultProjectionHandle,
  RECIPIENT_KEY_KIND,
  type KeyWrapperRecipient,
  type SecretKeyHandle,
} from "@palladin/crypto";

/** The signed-in member's own encryption key. Worker memory only. */
export interface MemberKey {
  /** Member key directory version from authenticated account state. */
  readonly memberKeyVersion: number;
  readonly privateKey: SecretKeyHandle;
}

type EncryptedVaultProjection = Parameters<typeof openVaultProjectionHandle>[0];
type OpenVaultProjectionResult = Awaited<ReturnType<typeof openVaultProjectionHandle>>;

/**
 * This member as a key-wrapper recipient, built only from the session's own
 * key and authenticated account state: the active suite, the version from
 * Identity, and the public key and its fingerprint computed from the private
 * key. An envelope addressed to any other key, suite or version fails closed.
 */
export async function memberRecipient(memberKey: MemberKey): Promise<KeyWrapperRecipient> {
  return {
    keySuiteId: KEY_WRAPPER_SUITE.active,
    keyKind: RECIPIENT_KEY_KIND.memberEncryption,
    keyVersion: memberKey.memberKeyVersion,
    publicKey: await deriveRecipientPublicKey(KEY_WRAPPER_SUITE.active, memberKey.privateKey),
    privateKey: memberKey.privateKey,
  };
}

/** Open the Member Vault key (a core handle the caller frees) and metadata with this member's own key. */
export async function openMemberVaultProjection(
  vault: EncryptedVaultProjection,
  memberKey: MemberKey,
  memberId: string,
): Promise<OpenVaultProjectionResult> {
  return openVaultProjectionHandle(vault, await memberRecipient(memberKey), memberId);
}
