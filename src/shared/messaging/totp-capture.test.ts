import { expect, it } from 'vitest';
import { TOTP_CAPTURE_CHANNEL as channel, isTotpContentCommand, isTotpPopupCommand } from './totp-capture';
it('separates content observations from native save commands and bounds payloads', () => {
  expect(isTotpContentCommand({ channel, type: 'observe', documentId: 'abcdefghijklmnop', uri: 'otpauth://totp/x?secret=AAAA', sequence: 1, manual: false })).toBe(true);
  expect(isTotpContentCommand({ channel, type: 'save', documentId: 'abcdefghijklmnop', id: 'a' })).toBe(false);
  expect(isTotpContentCommand({ channel, type: 'observe', documentId: 'abcdefghijklmnop', uri: 'x'.repeat(2049), sequence: 1, manual: false })).toBe(false);
  expect(isTotpPopupCommand({ channel, type: 'save', id: 'a', targetId: 'b', replace: false })).toBe(true);
  expect(isTotpPopupCommand({ channel, type: 'observe', uri: 'x' })).toBe(false);
});
it('sends no TOTP values to the page in a worker verification request', async () => {
  const { isTotpVerificationRequest, isTotpVerificationResponse } = await import('./totp-capture');
  expect(isTotpVerificationRequest({ channel, type: 'verify-page' })).toBe(true);
  expect(isTotpVerificationRequest({ channel, type: 'verify-page', expected: { secret: 'JBSWY3DPEHPK3PXP' } })).toBe(false);
  expect(isTotpVerificationResponse(null)).toBe(true);
  expect(isTotpVerificationResponse('otpauth://totp/x?secret=AAAA')).toBe(true);
  expect(isTotpVerificationResponse('x'.repeat(2049))).toBe(false);
});

it('requires a bounded Entry reference for native manual scans', () => {
  expect(isTotpPopupCommand({ channel, type: 'scan' })).toBe(false);
  expect(isTotpPopupCommand({ channel, type: 'scan', entry: { id: 'entry', vaultId: 'vault' } })).toBe(true);
  expect(isTotpPopupCommand({ channel, type: 'scan', entry: { id: '', vaultId: 'vault' } })).toBe(false);
  expect(isTotpPopupCommand({ channel, type: 'scan', entry: { id: 'entry', vaultId: 'vault', extra: true } })).toBe(false);
});

it('accepts only boolean cross-domain confirmation on native save', () => {
  const save = { channel, type: 'save', id: 'candidate', targetId: 'target', replace: false };
  expect(isTotpPopupCommand({ ...save, confirmDomainMismatch: true })).toBe(true);
  expect(isTotpPopupCommand({ ...save, confirmDomainMismatch: 'true' })).toBe(false);
});
