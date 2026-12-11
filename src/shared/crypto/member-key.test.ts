import {
  computeRecipientFingerprint,
  createVaultProtocolPayload,
  generateRecipientKeyPairHandle,
  openVaultProjectionHandle,
  openMemberVaultKeyHandle,
  RECIPIENT_KEY_KIND,
  sealKey,
  toBase64Url,
  type SecretKeyHandle,
} from '@palladin/crypto'
import { beforeAll, describe, expect, it } from 'vitest'

import { memberVaultKeyEnvelopeSchema } from '../../background/vault/protocol2/vault-key-material-schema'
import { memberRecipient } from './member-key'

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111'
const VAULT_ID = '22222222-2222-4222-8222-222222222222'
const MEMBER_ID = '33333333-3333-4333-8333-333333333333'

/** A real Vault key handle, created by the production Vault producer for another member. */
async function createVaultKey(): Promise<SecretKeyHandle> {
  const creator = await generateRecipientKeyPairHandle()
  const memberKey = { keySuiteId: creator.keySuiteId, keyKind: RECIPIENT_KEY_KIND.memberEncryption, keyVersion: 1,
    publicKey: creator.publicKey, privateKey: creator.privateKey }
  const payload = await createVaultProtocolPayload({ vaultId: VAULT_ID, organizationId: ORGANIZATION_ID, memberId: MEMBER_ID,
    memberKeyVersion: 1, memberKey, metadata: { schema: 'palladin.member-vault-metadata.v1', name: 'Fixture', description: null,
      icon: null, color: null, grantMode: 'granular' } })
  const { vaultKey } = await openVaultProjectionHandle({ id: VAULT_ID, organizationId: ORGANIZATION_ID, protocolVersion: 2, metadataRevision: '1', memberSequence: '1',
    discoverySequence: '1', memberKeyGeneration: 1, ...payload, memberVaultKey: payload.creatorVaultKey } as never, memberKey, MEMBER_ID)
  creator.privateKey.free()
  return vaultKey
}
let VAULT_KEY: SecretKeyHandle

/** The member Vault key wrapper as the backend sends it: registry names, algorithm only in wrapperSuiteId. */
type MemberKeyPair = Awaited<ReturnType<typeof generateRecipientKeyPairHandle>>

async function wireEnvelope(recipient: MemberKeyPair) {
  const fingerprint = toBase64Url(computeRecipientFingerprint(
    recipient.keySuiteId, RECIPIENT_KEY_KIND.memberEncryption, recipient.publicKey))
  const wire = {
    protocolVersion: 2,
    wrapperSuiteId: recipient.keySuiteId as string,
    purpose: 'memberVaultKey',
    scope: { organizationId: ORGANIZATION_ID, vaultId: VAULT_ID, memberId: MEMBER_ID },
    resourceRevision: '3',
    wrappedKeyVersion: 3,
    memberKeyGeneration: 2,
    recipientKeyKind: 'memberEncryption',
    recipientKeyVersion: 4,
    recipientFingerprint: fingerprint,
  }
  const descriptor = { ...wire, purpose: 1, recipientKeyKind: RECIPIENT_KEY_KIND.memberEncryption }
  const encodedSealedKeyPackage = await sealKey(descriptor, VAULT_KEY, {
    keySuiteId: recipient.keySuiteId, keyKind: RECIPIENT_KEY_KIND.memberEncryption, keyVersion: 4, publicKey: recipient.publicKey,
  })
  return { wrappedVaultKey: { descriptor: wire, encodedSealedKeyPackage } }
}

function parse(wire: unknown) {
  return memberVaultKeyEnvelopeSchema.parse(wire)
}

describe('member Vault key through the neutral key wrapper', () => {
  let member: MemberKeyPair
  let envelope: Awaited<ReturnType<typeof wireEnvelope>>

  beforeAll(async () => {
    VAULT_KEY = await createVaultKey()
    member = await generateRecipientKeyPairHandle()
    envelope = await wireEnvelope(member)
  })

  it('opens a post-quantum member envelope with the Identity v2 member key', async () => {
    const recipient = await memberRecipient({ memberKeyVersion: 4, privateKey: member.privateKey })

    const vaultKey = await openMemberVaultKeyHandle(parse(envelope), recipient)
    expect(vaultKey.matches(VAULT_KEY)).toBe(true)
    vaultKey.free()
  })

  it('fails closed for an envelope addressed to another member key', async () => {
    const other = await generateRecipientKeyPairHandle()
    const recipient = await memberRecipient({ memberKeyVersion: 4, privateKey: other.privateKey })

    await expect(openMemberVaultKeyHandle(parse(envelope), recipient)).rejects.toMatchObject({ code: 'recipient-mismatch' })
  })

  it('fails closed when the envelope names another member key version', async () => {
    const recipient = await memberRecipient({ memberKeyVersion: 5, privateKey: member.privateKey })

    await expect(openMemberVaultKeyHandle(parse(envelope), recipient)).rejects.toMatchObject({ code: 'recipient-mismatch' })
  })

  type Descriptor = Awaited<ReturnType<typeof wireEnvelope>>['wrappedVaultKey']['descriptor']
  it.each<[string, (descriptor: Descriptor) => Partial<Descriptor>, string]>([
    ['an unregistered suite', () => ({ wrapperSuiteId: 'palladin-unknown-v9' }), 'unsupported-suite'],
    ['a substituted recipient fingerprint', () => ({ recipientFingerprint: toBase64Url(new Uint8Array(32)) }), 'recipient-mismatch'],
    ['a substituted Vault scope', (descriptor) => ({ scope: { ...descriptor.scope, vaultId: '44444444-4444-4444-8444-444444444444' } }), 'open-failed'],
  ])('fails closed for %s', async (_name, change, code) => {
    const descriptor = envelope.wrappedVaultKey.descriptor
    const wire = { wrappedVaultKey: { ...envelope.wrappedVaultKey, descriptor: { ...descriptor, ...change(descriptor) } } }
    const recipient = await memberRecipient({ memberKeyVersion: 4, privateKey: member.privateKey })

    await expect(openMemberVaultKeyHandle(parse(wire), recipient)).rejects.toMatchObject({ code })
  })

  it.each([
    ['an algorithm-named key kind', { recipientKeyKind: 'memberX25519' }],
    ['a non-member purpose', { purpose: 'grantDek' }],
    // key-wrapper v1 descriptor.absentFields: an explicitly present null is malformed.
    ['scope-null-agent', { scope: { organizationId: ORGANIZATION_ID, vaultId: VAULT_ID, memberId: MEMBER_ID, agentId: null } }],
    ['member-key-generation-null-where-forbidden', { memberKeyGeneration: null }],
    ['parent-descriptor-hash-null-where-forbidden', { parentDescriptorHash: null }],
  ])('rejects %s at the wire boundary', (_name, change) => {
    const wire = { wrappedVaultKey: { ...envelope.wrappedVaultKey, descriptor: { ...envelope.wrappedVaultKey.descriptor, ...change } } }

    expect(memberVaultKeyEnvelopeSchema.safeParse(wire).success).toBe(false)
  })
})
