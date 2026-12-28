/** Real Vault keys for tests, and stand-ins for the two modules that open them. It imports no worker code, so a module mock may load it. */
import { createHash, randomBytes } from 'node:crypto';
import { sealXWingPackageWithRandomness } from '@palladin/crypto-testing';
import {
  computeRecipientFingerprint, encodeBase64Url, encodeKeyWrapperContext, ENVELOPE_PURPOSE, generateHybridVaultSigningKey, generateRecipientKeyPairHandle,
  KEY_WRAPPER_PURPOSE, openKeyHandle, openVaultDerivedKey, RECIPIENT_KEY_KIND, sealVaultDerivedEnvelope, type SecretKeyHandle,
} from '@palladin/crypto';

export const USER = '11111111-1111-4111-8111-111111111111';
export const ORG = '33333333-3333-4333-8333-333333333333';
export const VAULT = '22222222-2222-4222-8222-222222222222';

/** One handle for a whole test file; the code under test frees what it opens. */
const lasting = (handle: SecretKeyHandle): SecretKeyHandle => Object.assign(handle, { free: () => undefined });

async function makeVaultKeys() {
  const pair = await generateRecipientKeyPairHandle();
  const scope = { organizationId: ORG, vaultId: VAULT };
  const descriptor = {
    protocolVersion: 2, wrapperSuiteId: pair.keySuiteId, purpose: KEY_WRAPPER_PURPOSE.memberVaultKey, scope: { ...scope, memberId: USER },
    resourceRevision: '1', wrappedKeyVersion: 1, memberKeyGeneration: 1, recipientKeyKind: RECIPIENT_KEY_KIND.memberEncryption, recipientKeyVersion: 1,
    recipientFingerprint: encodeBase64Url(computeRecipientFingerprint(pair.keySuiteId, RECIPIENT_KEY_KIND.memberEncryption, pair.publicKey)),
  };
  const context = new Uint8Array(createHash('sha256').update('PLDNX2CTX').update(encodeKeyWrapperContext(descriptor)).digest());
  const sealed = encodeBase64Url(sealXWingPackageWithRandomness(new Uint8Array(randomBytes(32)), pair.publicKey, context, new Uint8Array(randomBytes(64))));
  const vaultKey = await openKeyHandle(descriptor, sealed, { keySuiteId: pair.keySuiteId, keyKind: RECIPIENT_KEY_KIND.memberEncryption, keyVersion: 1,
    publicKey: pair.publicKey, privateKey: pair.privateKey }, 'vault-key');
  const discoveryKey = openVaultDerivedKey(await sealVaultDerivedEnvelope(vaultKey, {
    protocolVersion: 2, cryptoSuiteId: 'palladin-vault-xchacha-v1', purpose: ENVELOPE_PURPOSE.vaultDiscoveryKeyByVk, scope,
    resourceRevision: '1', keyVersion: 1, binding: { wrappingVaultKeyVersion: 1 },
  }, new Uint8Array(randomBytes(32))), vaultKey, { ...scope, keyVersion: 1 }, 'vault-discovery-key');
  const signing = await generateHybridVaultSigningKey(1);
  return { vaultKey: lasting(vaultKey), discoveryKey: lasting(discoveryKey), signingKey: lasting(signing.privateKey), publication: signing.publication };
}
export const vaultKeys = await makeVaultKeys();

/** Replacements for the Vault projection; everything inside the Vault stays real. */
export const memberKeyModule = { openMemberVaultProjection: async () => ({ vaultKey: vaultKeys.vaultKey, metadata: { name: 'Work' } }) };
export const vaultKeysModule = { openVaultDiscoveryKey: () => vaultKeys.discoveryKey, openVaultManifestSigningKey: () => vaultKeys.signingKey };
