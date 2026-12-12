/**
 * Structural bounds of a captured `otpauth://totp` URI. Content scripts run without the
 * crypto core, so this pre-check is all they apply; the worker parses the URI authoritatively.
 */
export function isCapturedTotpUriCandidate(value: string): boolean {
  if (value.length > 2048 || value.length < 1 || value.trim() !== value) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'otpauth:' || url.hostname !== 'totp' || url.username || url.password || url.port || url.hash) return false;
    for (const key of ['secret', 'digits', 'period', 'algorithm', 'issuer']) {
      if (url.searchParams.getAll(key).length > 1) return false;
    }
    const secret = url.searchParams.get('secret');
    const digits = url.searchParams.get('digits');
    const period = url.searchParams.get('period');
    const algorithm = url.searchParams.get('algorithm');
    if (!secret || secret.length > 256) return false;
    if (digits !== null && digits !== '6' && digits !== '8') return false;
    if (period !== null && (!/^[1-9]\d{0,3}$/.test(period) || Number(period) > 3600)) return false;
    if (algorithm !== null && !['SHA1', 'SHA256', 'SHA512'].includes(algorithm.toUpperCase())) return false;
    return true;
  } catch { return false; }
}

/**
 * Deduplicates equivalent setup URIs in the content script (link and QR of one setup).
 * It is not an authority: a wrong merge or split only hides capture, and the worker
 * compares the reported URI after its own parse.
 */
export function capturedTotpUriKey(value: string): string {
  const url = new URL(value);
  const parameter = (key: string) => url.searchParams.get(key);
  const label = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  const separator = label.indexOf(':');
  return JSON.stringify([
    (parameter('secret') ?? '').replace(/[\s=]/g, '').toUpperCase(),
    (parameter('algorithm') ?? 'SHA1').toUpperCase(),
    Number(parameter('digits') ?? 6),
    Number(parameter('period') ?? 30),
    parameter('issuer') ?? (separator >= 0 ? label.slice(0, separator).trim() : null),
    (separator >= 0 ? label.slice(separator + 1) : label).trim(),
  ]);
}
