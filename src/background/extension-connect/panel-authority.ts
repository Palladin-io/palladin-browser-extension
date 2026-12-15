import { normalizeServerUrl } from "@shared/config/server";
import type { Connection } from "@shared/config/connection";
import type { PanelAuthority } from "./receiver";

/**
 * The active connection saved in extension-owned Settings or, on a fresh install
 * with none, the packaged API and panel pair. Never derived from a message.
 */
export function panelAuthority(active: Connection | undefined, currentApiUrl: string,
  packagedApiUrl: string, packagedWebUrl: string): PanelAuthority | null {
  const apiUrl = active ? active.apiUrl : normalizeServerUrl(packagedApiUrl);
  if (!apiUrl || currentApiUrl !== apiUrl) return null;
  const apiOrigin = originOf(apiUrl);
  const webOrigin = originOf(active ? active.webUrl : packagedWebUrl);
  // The contract binds exact origins; an API base URL with a path has none.
  if (!apiOrigin || apiOrigin !== apiUrl || !webOrigin) return null;
  return { apiUrl, apiOrigin, webOrigin };
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password ? parsed.origin : null;
  } catch {
    return null;
  }
}
