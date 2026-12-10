import type { SharedUnlockTransportPolicy } from '@palladin/crypto'
import { createSharedUnlockSourceOffer, type SecretKeyHandle } from '@palladin/crypto'
import { releaseKey } from './core'
import type { SharedUnlockOperationMaterial } from './shared-unlock-receiver'
import { recoverSharedUnlockPrivateKey } from './shared-unlock-keys'

/** Encapsulates once to the recipient key received over the verified browser route.
 * Own verified MK/private key are borrowed only for seal; the private key recovered for the check is owned here. */
export async function createSharedUnlockSourceCrypto(verifiedRecipient: { publicKey: string; proofPublicKey: string },
  assertCurrent: () => void, transportPolicy: SharedUnlockTransportPolicy = {}) {
  const recipient = { ...verifiedRecipient }
  const policy = { allowHttpOrigins: transportPolicy.allowHttpOrigins?.slice() ?? [] }
  const offer = await createSharedUnlockSourceOffer({ recipientPublicKey: recipient.publicKey, assertCurrent, transportPolicy: policy })
  let closed = false
  let sealed = false
  const check = () => { if (closed) throw new Error('Shared unlock source disposed'); assertCurrent() }
  try { check() } catch (error) { offer.dispose(); throw error }
  return {
    recipientPublicKey: offer.recipientPublicKey,
    kemCiphertext: offer.kemCiphertext,
    async seal(operation: SharedUnlockOperationMaterial, masterKey: SecretKeyHandle, ownPrivateKey: SecretKeyHandle) {
      check()
      if (sealed) throw new Error('Shared unlock source already used')
      sealed = true
      const current = { ...operation, context: { ...operation.context }, keyContext: { ...operation.keyContext } }
      if (current.recipientPublicKey !== offer.recipientPublicKey || current.kemCiphertext !== offer.kemCiphertext
        || current.recipientProofPublicKey !== recipient.proofPublicKey) throw new Error('Shared unlock participant binding failed')
      // bind rejects an Identity transcript hash that differs from our own transcript.
      const participant = offer.bind(current.context, current.transcriptHash)
      try {
        const privateKey = await recoverSharedUnlockPrivateKey(masterKey, current.keyContext,
          current.context.accountId, current.context.keyContextDigest, check)
        try {
          check()
          if (!privateKey.matches(ownPrivateKey)) throw new Error('Shared unlock own member key differs')
          const envelope = await participant.seal(masterKey)
          check()
          return envelope
        } finally { releaseKey(privateKey) }
      } finally { participant.dispose() }
    },
    dispose() { closed = true; offer.dispose() },
  }
}
