import { z } from "zod";

const key = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
// Canonical unpadded base64url: X-Wing public key (1216 bytes) and KEM ciphertext (1120 bytes).
const xwingPublicKey = z.string().regex(/^[A-Za-z0-9_-]{1621}[AQgw]$/);
const kemCiphertext = z.string().regex(/^[A-Za-z0-9_-]{1493}[AQgw]$/);
// Hybrid Ed25519 + ML-DSA-65 shared unlock proof public key (1984 bytes).
const proofPublicKey = z.string().regex(/^[A-Za-z0-9_-]{2645}[AQgw]$/);
const uuid = z.string().uuid();
const uint = z.number().int().min(0).max(0xffff_ffff);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const text = z.string().min(1).max(2048);
const context = z.object({ protocol: z.literal("palladin.shared-unlock.v2"), direction: z.enum(["web-to-extension", "extension-to-web"]),
  operationId: uuid, accountId: uuid, organizationId: uuid, apiOrigin: text, webOrigin: text, extensionId: z.string().min(1).max(256),
  documentBinding: z.string().min(1).max(256), webGeneration: key, extensionGeneration: key, linkId: uuid,
  linkEpoch: uint, preferenceRevision: uint, authorizationVersion: uint, keyContextDigest: key,
  issuedAtMs: time, expiresAtMs: time, unlockedAtMs: time, idleDeadlineMs: time, absoluteDeadlineMs: time, offlineDeadlineMs: time }).strict();
const keyContext = z.object({ accountId: uuid, securityVersion: uint, minimumSecurityVersion: uint,
  kdfProfileId: z.string().min(1).max(128), kdfSalt: z.string().min(1).max(128), credentialRevision: uint,
  privateKeyWrapRevision: uint, memberKeyVersion: uint, publicKey: xwingPublicKey,
  encryptedPrivateKey: z.string().min(1).max(5462).regex(/^[A-Za-z0-9_-]+$/) }).strict();
const operation = z.object({ context, recipientPublicKey: xwingPublicKey, kemCiphertext, recipientProofPublicKey: proofPublicKey,
  challenge: key, transcriptHash: key, keyContext }).strict();
const envelope = z.object({ protocol: z.literal("palladin.shared-unlock.v2"), suite: z.literal("XWING-HKDF-SHA256-XCHACHA20POLY1305"),
  context, recipientPublicKey: xwingPublicKey, kemCiphertext, nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  ciphertext: z.string().regex(/^[A-Za-z0-9_-]{64}$/) }).strict();

/** Independent browser input boundary. Identity REST remains typed; crypto
 * binding and commitments still belong to the source/receiver SDK transaction. */
const payloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("link-invalidated") }).strict(),
  z.object({ kind: z.literal("preference-invalidated") }).strict(),
  z.object({ kind: z.literal("link-reconnect"), accountId: uuid, linkId: uuid, reconnectRevision: uint }).strict(),
  z.object({ kind: z.literal("link-reconnect-ack"), accountId: uuid, linkId: uuid, reconnectRevision: uint }).strict(),
  z.object({ kind: z.literal("state"), stateId: key, accountId: uuid.nullable(),
    status: z.enum(["signed-out", "locked", "unlocked"]), generation: key,
    source: z.object({ organizationId: uuid, sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }).strict().nullable() }).strict(),
  z.object({ kind: z.literal("link"), webStateId: key, extensionStateId: key, accountId: uuid, linkId: uuid }).strict(),
  z.object({ kind: z.literal("link-selected"), webStateId: key, extensionStateId: key, accountId: uuid, linkId: uuid }).strict(),
  z.object({ kind: z.literal("prepare"), webStateId: key, extensionStateId: key, accountId: uuid,
    organizationId: uuid, linkId: uuid, linkEpoch: uint, preferenceRevision: uint }).strict(),
  z.object({ kind: z.literal("prepared") }).strict(),
  z.object({ kind: z.literal("source-offer") }).strict(),
  z.object({ kind: z.literal("receiver-offer"), publicKey: xwingPublicKey, proofPublicKey }).strict(),
  z.object({ kind: z.literal("handoff"), operation, envelope }).strict(),
  z.object({ kind: z.literal("device-ack-v1"), operationId: uuid, webGeneration: key, extensionGeneration: key, receipt: key }).strict(),
  z.object({ kind: z.literal("device-v1"), packet: z.string().regex(/^[A-Za-z0-9_-]{96}$/) }).strict(),
  z.object({ kind: z.literal("ack"), operationId: uuid, webGeneration: key, extensionGeneration: key }).strict(),
  z.object({ kind: z.literal("cancel") }).strict(),
]);
export const sharedUnlockOperationSchema = z.object({ attemptId: key, payload: payloadSchema }).strict();
export type SharedUnlockOperationMessage = z.infer<typeof sharedUnlockOperationSchema>;
export const sharedUnlockOperationFrameSchema = z.object({ type: z.literal("operation"),
  protocol: z.enum(["palladin.shared-unlock.browser.v1", "palladin.shared-unlock.browser.v2"]), apiUrl: text, webNonce: key, channelId: key,
  documentBinding: z.string().min(1).max(256), attemptId: key, payload: payloadSchema }).strict().refine(frame => frame.protocol !== "palladin.shared-unlock.browser.v1"
    || frame.payload.kind !== "state" || frame.payload.source?.sequence === undefined);
export type SharedUnlockOperationFrame = z.infer<typeof sharedUnlockOperationFrameSchema>;
