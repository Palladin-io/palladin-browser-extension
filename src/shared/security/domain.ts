/**
 * Canonical HTTPS and registrable-domain gate shared by the service worker and
 * isolated content script. Keeping one implementation prevents the final
 * pre-write check from accepting a broader origin set than the worker.
 */
import { getDomain, getHostname } from "tldts";

const PSL_OPTIONS = { allowPrivateDomains: true } as const;

export function registrableDomain(input: string | undefined | null): string | null {
  if (!input) return null;
  return getDomain(input, PSL_OPTIONS);
}

export interface MatchOptions {
  readonly exactSubdomain?: boolean;
}

/** Lowercase host of a URL or a stored domain; null when it is not under a registrable domain. */
export function matchableHost(input: string | undefined | null): string | null {
  if (!input || getDomain(input, PSL_OPTIONS) === null) return null;
  return getHostname(input, PSL_OPTIONS)?.toLowerCase().replace(/\.$/, "") ?? null;
}

export function matchesTab(
  tabUrl: string | undefined | null,
  entryDomain: string | undefined | null,
  options: MatchOptions = {},
): boolean {
  const tabHost = matchableHost(tabUrl);
  const entryHost = matchableHost(entryDomain);
  if (tabHost === null || entryHost === null) return false;
  if (options.exactSubdomain !== false) return tabHost === entryHost;
  return registrableDomain(tabHost) === registrableDomain(entryHost);
}

/**
 * Agent Inject uses the runtime-authenticated Entry host, not a caller-supplied
 * registrable-domain hint. Match the exact host or one of its descendants so an
 * Entry bound to login.example.com cannot release into evil.example.com.
 */
export function matchesAgentInjectionTarget(
  tabUrl: string | undefined | null,
  expectedDomain: string | undefined | null,
): boolean {
  if (!tabUrl || !expectedDomain || registrableDomain(expectedDomain) === null) return false;
  try {
    const active = new URL(tabUrl).hostname.toLowerCase().replace(/\.$/, "");
    const expected = expectedDomain.toLowerCase().replace(/\.$/, "");
    return active === expected || active.endsWith(`.${expected}`);
  } catch {
    return false;
  }
}

export function isSecurePage(tabUrl: string | undefined | null): boolean {
  if (!tabUrl) return false;
  try {
    return new URL(tabUrl).protocol === "https:";
  } catch {
    return false;
  }
}

/** WebAuthn scope: over HTTPS, the rpId covers its own host and every subdomain of it. */
export function matchesPasskeyRpId(
  tabUrl: string | undefined | null,
  rpId: string | undefined | null,
): boolean {
  return isSecurePage(tabUrl) && matchesAgentInjectionTarget(tabUrl, rpId);
}
