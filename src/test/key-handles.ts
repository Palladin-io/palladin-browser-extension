import { SecretKeyHandle, type SecretKeyKind } from '@palladin/crypto';

/** A core key handle built from fixture bytes (tests only; production keys never pass through JS). */
export function testKeyHandle(kind: SecretKeyKind, bytes: Uint8Array): SecretKeyHandle {
  return SecretKeyHandle.importBytes(kind, bytes.slice());
}

/** The core rejects every use of a freed handle, so a failing self-comparison means it was released. */
export function isReleased(handle: SecretKeyHandle): boolean {
  try { handle.matches(handle); return false; } catch { return true; }
}
