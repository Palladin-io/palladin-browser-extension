import { parseOtpauthUri, type TotpParams } from '@palladin/crypto';
import { isCapturedTotpUriCandidate } from './totp-uri';

/** Parse untrusted setup data with bounds before passing it to shared crypto. */
export function parseCapturedTotp(value: string): TotpParams | null {
  if (!isCapturedTotpUriCandidate(value)) return null;
  try {
    const parsed = parseOtpauthUri(value);
    if (!parsed || ![6, 8].includes(parsed.digits) || parsed.secret.length > 256) return null;
    return parsed;
  } catch { return null; }
}

/** Canonical identity for in-memory comparison only; never expose or persist it. */
export type CapturedTotpIdentityFields = Pick<TotpParams, 'secret' | 'algorithm' | 'digits' | 'period'> & { issuer?: string | null; account?: string | null };
export function capturedTotpIdentity(value: CapturedTotpIdentityFields): string {
  return JSON.stringify([value.secret.replace(/=+$/, ''), value.algorithm, value.digits, value.period, value.issuer ?? null, value.account ?? null]);
}
