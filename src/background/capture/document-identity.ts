/** Legacy route IDs identify original Ports, never browser-issued documents. */
export interface CaptureDocumentIdentity {
    readonly browserDocumentId?: string;
    readonly legacyRouteId?: string;
}
export function captureDocumentKey(source: CaptureDocumentIdentity): string {
    if (source.browserDocumentId && !source.legacyRouteId)
        return source.browserDocumentId;
    if (source.legacyRouteId && !source.browserDocumentId)
        return `legacy:${source.legacyRouteId}`;
    return '';
}
export function captureTopDocumentKey(source: CaptureDocumentIdentity & {
    topDocumentId?: string;
    legacyTopRouteId?: string;
}): string {
    return source.legacyTopRouteId ? `legacy:${source.legacyTopRouteId}` : source.topDocumentId ?? '';
}
export function sameHttpsOrigin(left: string, right: string): boolean {
  try {
    const first = new URL(left);
    const second = new URL(right);
    return (
      first.protocol === "https:" &&
      second.protocol === "https:" &&
      first.origin === second.origin
    );
  } catch {
    return false;
  }
}
