import { openVaultDerivedKey, openVaultSigningKey, vaultSigningPublication, type SecretKeyHandle } from '@palladin/crypto';
import type { EncryptedVaultSummary } from './contracts';

type VaultKeyEnvelope = Parameters<typeof openVaultDerivedKey>[0];

/** The Vault Discovery key as a core handle, bound to the authenticated Vault and its current epoch. */
export function openVaultDiscoveryKey(vault: EncryptedVaultSummary, vaultKey: SecretKeyHandle): SecretKeyHandle {
  return openVaultDerivedKey(vault.discoveryKey, vaultKey, {
    organizationId: vault.organizationId, vaultId: vault.id, keyVersion: vault.currentKeyEpoch.vdkVersion,
  }, 'vault-discovery-key');
}

/** The Vault signing key as a core handle, bound to the Vault's authenticated signing-key publication. */
export function openVaultManifestSigningKey(vault: EncryptedVaultSummary, envelope: VaultKeyEnvelope, vaultKey: SecretKeyHandle): SecretKeyHandle {
  return openVaultSigningKey(envelope, vaultKey, {
    organizationId: vault.organizationId, vaultId: vault.id, keyVersion: vault.currentKeyEpoch.manifestSigningKeyVersion,
  }, vaultSigningPublication(vault.vaultManifestSigningPublicKey));
}
