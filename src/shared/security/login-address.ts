import { matchableHost, registrableDomain } from './domain';

const MAX_PATH = 200;
const PATH = /^\/[A-Za-z0-9/_.~-]*$/;
const LOCAL_HOST = /(?:^|\.)(?:localhost|local|internal)$/;
/** Opening such a path by itself could end a session or start a registration. */
const UNSAFE_PATH = /(?:^|[/_.-])(?:log-?_?(?:out|off)|sign-?_?(?:out|off|up)|wyloguj|register|registration)(?:[/_.-]|$)/i;

/**
 * Where a login form lives: `https://` host and path, without query or fragment. Null for anything
 * that is not a public address or whose path could be one-time or personal.
 */
export function loginAddressOf(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== ''
    || !isPublicHost(url.hostname) || url.pathname.length > MAX_PATH || !PATH.test(url.pathname)
    || UNSAFE_PATH.test(url.pathname) || url.pathname.split('/').some(looksOneTime)) return null;
  return `https://${url.hostname}${url.pathname}`;
}

/** The exact form a stored or downloaded address must have before it may be used for this Entry host. */
export function isLoginAddressFor(siteHost: string, loginUrl: string): boolean {
  return siteHostOf(siteHost) === siteHost && loginAddressOf(loginUrl) === loginUrl
    && registrableDomain(loginUrl) === registrableDomain(siteHost);
}

/** Normalized host of a Credential Entry, the key under which its login address is known. */
export function siteHostOf(domain: string | undefined): string | null {
  const host = matchableHost(domain);
  return host !== null && isPublicHost(host) ? host : null;
}

function isPublicHost(host: string): boolean {
  return !host.endsWith('.') && !LOCAL_HOST.test(host) && registrableDomain(host) !== null;
}

/** The length limit also covers every UUID. */
function looksOneTime(segment: string): boolean {
  return segment.length >= 20
    || (segment.length >= 8 && /[a-z]/i.test(segment) && (segment.match(/\d/g)?.length ?? 0) >= 4);
}
