import { registrableDomain } from '@shared/security/domain';
import { loginAddressOf } from '@shared/security/login-address';
import { MAX_PAGE_LINKS } from '@shared/messaging/one-click';
import { isVisibleScopeHint } from './login-controls';
import { queryOpenElements } from './open-dom';
import { declinesAutofill } from './signed-out';

const MAX_ANCHORS = 2_000;

/** Possible login addresses among the links of this site that the user can see, whatever their text or icon. */
export function visibleSiteLinks(doc: Document): string[] {
  const site = registrableDomain(doc.location.hostname);
  const links = new Set<string>();
  if (site === null) return [];
  for (const anchor of queryOpenElements<HTMLAnchorElement>(doc, 'a[href]').slice(0, MAX_ANCHORS)) {
    if (links.size >= MAX_PAGE_LINKS) break;
    if (anchor.protocol !== 'https:' || anchor.port !== '' || registrableDomain(anchor.hostname) !== site) continue;
    const link = loginAddressOf(anchor.href);
    if (link === null || links.has(link) || !isShown(anchor) || declinesAutofill(anchor)) continue;
    links.add(link);
  }
  return [...links];
}

function isShown(anchor: HTMLAnchorElement): boolean {
  const { scrollX, scrollY } = anchor.ownerDocument.defaultView!;
  // An anchor may have no box of its own around an icon.
  return [anchor, ...anchor.children].some(element => {
    const box = element.getBoundingClientRect();
    return box.width > 1 && box.height > 1 && box.right + scrollX > 0 && box.bottom + scrollY > 0 && isVisibleScopeHint(element);
  });
}
