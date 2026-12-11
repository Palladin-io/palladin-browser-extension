import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import './crypto-core.mjs'
import * as crypto from '@palladin/crypto'
// The agent side runs in Rust in production; the test-only core simulates it.
import * as agentCrypto from '@palladin/crypto-testing'

export async function createCaptureGrantFixture(organizationId, vaultId) {
  const agent = agentCrypto.generateAgentKeyPair()
  const agentId = randomUUID()
  const publicKey = crypto.toBase64(agent.publicKey)
  const common = { vaultId, agentId, agentAccessEpoch: 1, agentPublicKey: publicKey, agentKeySuiteId: agent.keySuiteId,
    recipientAgentKeyVersion: 1, methods: 'get, exec, inject', entryId: null,
    entryScopes: [], scriptScopes: [], scriptPackageRevision: null, expiresAt: null, queryLimit: null, queryCount: 0 }
  const grants = [{ ...common, id: randomUUID(), type: 'full' }]
  return {
    grants,
    addGranular(entryId) {
      const grant = { ...common, id: randomUUID(), type: 'granular', entryId,
        methods: 'inject', queryLimit: 10, queryCount: 2,
        entryScopes: [{ entryId, fieldIds: ['credential.password'], grantEnvelopeRevision: '1', grantKeyVersion: 1 }] }
      grants.push(grant)
      return grant
    },
    addScript(scriptEntryId, entryId) {
      const grant = { ...common, id: randomUUID(), type: 'scriptExecution', methods: 'exec',
        scriptPackageRevision: '1', scriptScopes: [
          { entryId: scriptEntryId, entryRevision: '1', isScript: true },
          { entryId, entryRevision: '1', isScript: false },
        ] }
      grants.push(grant)
      return grant
    },
    async verifyScript(sealed, grant, vault, entryId, expectedPassword) {
      let opened
      try {
        opened = agentCrypto.openScriptExecutionPackageAsAgent(sealed, agent, {
          organizationId, vaultId, grantId: grant.id, agentId, agentAccessEpoch: 1,
          scriptEntryId: grant.scriptScopes[0].entryId, scriptRevision: '1', packageRevision: '2',
          recipientAgentKeyVersion: 1, vaultSigningKeyVersion: 1,
          vaultSigningKeyFingerprint: vault.vaultManifestSigningPublicKey.fingerprint,
          vaultSigningPublication: crypto.vaultSigningPublication(vault.vaultManifestSigningPublicKey),
        })
        assert.equal(opened.entries.length, 1)
        assert.equal(opened.entries[0].entryId, entryId)
        assert.equal(opened.entries[0].entryRevision, '2')
        // A Discovery field in a Script reference is delivered at runtime (script-execution v1).
        assert.deepEqual(crypto.parseScriptReferencePayload(opened.entries[0].encodedGrantPayload).fields, [
          { id: 'credential.password', kind: 'concealed', mode: 'value', value: expectedPassword },
          { id: 'credential.username', kind: 'text', mode: 'runtime', value: 'grant-user' },
        ])
        assert.deepEqual(opened.manifest.references.map((ref) => ref.fieldId).sort(), ['credential.password', 'credential.username'])
      } finally {
        for (const entry of opened?.entries ?? []) entry.encodedGrantPayload.fill(0)
      }
    },
    async verifyGranular(envelope, grant, entryRevision, expectedPassword) {
      assert.deepEqual(envelope.fieldIds, ['credential.password'])
      const plaintext = agentCrypto.openGrantEnvelopeAsAgent(envelope, { ...agent, keyVersion: 1 }, {
        organizationId, vaultId, entryId: grant.entryId, grantId: grant.id, agentId, resourceRevision: '2', keyVersion: 2,
        memberKeyGeneration: 1, entryRevision: String(entryRevision), methods: 4, deliveryPolicy: 0,
        fieldIds: ['credential.password'], remainingUses: 8 })
      try {
        assert.deepEqual(crypto.parseGrantPayload(plaintext), { schema: 'palladin.grant-payload.v1', entryType: 'credential',
          fields: [{ id: 'credential.password', kind: 'concealed', mode: 'value', value: expectedPassword }] })
      } finally {
        plaintext.fill(0)
      }
    },
    /** The agent reads AgentDiscovery with the Vault Discovery key wrapped to its own key, as in production. */
    async readDiscovery(envelope, discoveryKey, vdkVersion) {
      const wrappedVdk = await crypto.wrapKeyForRecipient(discoveryKey,
        { keySuiteId: agent.keySuiteId, keyKind: crypto.RECIPIENT_KEY_KIND.agentEncryption, keyVersion: 1, publicKey: agent.publicKey },
        { purpose: crypto.KEY_WRAPPER_PURPOSE.agentVaultDiscoveryKey, scope: { organizationId, vaultId, agentId },
          resourceRevision: String(vdkVersion), wrappedKeyVersion: vdkVersion })
      return agentCrypto.openAgentDiscoveryAsAgent(envelope, { wrappedVdk, agent: { ...agent, keyVersion: 1 },
        expected: { organizationId, vaultId, agentId, vdkVersion } })
    },
    close() { agent.privateKey.fill(0) },
  }
}
