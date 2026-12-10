import {
  deriveRecipientPublicKey, exportMasterKeyForDeviceEnvelope, generateRecipientKeyPairHandle, importMasterKeyFromDeviceEnvelope,
  KEY_WRAPPER_SUITE, openAccountPrivateKeyHandle, randomBytes, sealAccountPrivateKey, toBase64Url, type SecretKeyHandle,
} from '@palladin/crypto';

// Fixture keys come only from the core's permanent handle API, never from the transitional
// byte import/export that the package removes after the consumer migration.

/** A Master Key handle from fixture bytes; the caller's array is left intact. */
export function masterKeyHandle(bytes: Uint8Array): SecretKeyHandle {
  return importMasterKeyFromDeviceEnvelope(bytes.slice());
}

/** An independent handle holding the same Master Key (for checks that outlive the session's handle). */
export function copyMasterKey(masterKey: SecretKeyHandle): SecretKeyHandle {
  return importMasterKeyFromDeviceEnvelope(exportMasterKeyForDeviceEnvelope(masterKey));
}

/** A fresh Member key wrapped under `wrappingKey`, and `copies` independent handles of it. */
export async function memberKeyFixture(copies = 1, wrappingKey?: SecretKeyHandle) {
  const wrapping = wrappingKey ?? masterKeyHandle(await randomBytes(32));
  const pair = await generateRecipientKeyPairHandle();
  try {
    const sealed = sealAccountPrivateKey(pair.privateKey, wrapping);
    const handles = Array.from({ length: copies }, () => openAccountPrivateKeyHandle(sealed, wrapping));
    return { publicKey: pair.publicKey, sealed, handles };
  } finally {
    pair.privateKey.free();
    if (!wrappingKey) wrapping.free();
  }
}

// Distinct Member keys prepared once (the core is initialized by the setup file), so fixtures
// can take a handle synchronously: each call opens a new handle of the same key.
const memberKeyWrapping = masterKeyHandle(await randomBytes(32));
const memberKeys = await Promise.all([0, 1, 2, 3].map(async () => (await memberKeyFixture(0, memberKeyWrapping)).sealed));

/** A new handle of fixture Member key `variant`; equal variants hold equal keys. */
export function memberKeyHandle(variant = 0): SecretKeyHandle {
  return openAccountPrivateKeyHandle(memberKeys[variant]!, memberKeyWrapping);
}

/** The member public key a private key handle derives, as Identity publishes it. */
export async function memberPublicKey(privateKey: SecretKeyHandle): Promise<string> {
  return toBase64Url(await deriveRecipientPublicKey(KEY_WRAPPER_SUITE.active, privateKey));
}

/** The core rejects every use of a freed handle, so a failing self-comparison means it was released. */
export function isReleased(handle: SecretKeyHandle): boolean {
  try { handle.matches(handle); return false; } catch { return true; }
}
