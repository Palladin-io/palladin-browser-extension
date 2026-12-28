import { registrableDomain } from '@shared/security/domain';

export interface PasskeyScope {
  /** Serialized origin for client data, taken from the browser-authored frame URL. */
  readonly origin: string;
  readonly rpId: string;
}

/**
 * WebAuthn rpId scope for one browser-authored frame URL: HTTPS only, the rpId is the host or a
 * registrable parent of it, never a public suffix or an IP address. `requested` comes from the
 * page and is only ever narrowed against the frame URL, never trusted on its own.
 */
export function authorizePasskeyScope(frameUrl: string | undefined, requested: string | undefined): PasskeyScope | null {
  let url: URL;
  try { url = new URL(frameUrl ?? ''); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!host || host.endsWith('.') || host.startsWith('[') || /^[0-9.]+$/.test(host)) return null;
  const rpId = requested === undefined ? host : requested.toLowerCase();
  if (!/^[a-z0-9.-]{1,253}$/.test(rpId) || rpId.startsWith('.') || rpId.endsWith('.')) return null;
  if (rpId !== host && !host.endsWith(`.${rpId}`)) return null;
  const site = registrableDomain(host);
  if (site === null || registrableDomain(rpId) !== site || (rpId !== site && !rpId.endsWith(`.${site}`))) return null;
  return { origin: url.origin, rpId };
}
