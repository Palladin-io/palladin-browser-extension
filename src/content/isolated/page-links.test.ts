// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://www.example.com/" }
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { visibleSiteLinks } from './page-links';

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const [x, width] = (this.getAttribute('data-box') ?? '10,40').split(',').map(Number);
    return new DOMRect(x, 10, width, 20);
  });
});
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });
const links = (html: string) => { document.body.innerHTML = html; return visibleSiteLinks(document); };

if (typeof globalThis.DOMRect === 'undefined') {
  globalThis.DOMRect = class { constructor(readonly x: number, readonly y: number, readonly width: number, readonly height: number) {}
    get right() { return this.x + this.width; } get bottom() { return this.y + this.height; } } as unknown as typeof DOMRect;
}

it('lists links by destination, whatever their text or icon', () => {
  expect(links('<a href="/einloggen?next=/"><svg></svg></a><a href="https://accounts.example.com/x#y">Mój profil</a><a href="/einloggen">again</a>'))
    .toEqual({ links: ['https://www.example.com/einloggen', 'https://accounts.example.com/x'], hosts: ['www.example.com', 'accounts.example.com'] });
});
it('keeps the host of a link whose path cannot be an address', () => {
  expect(links('<a href="https://shop.example.com/a%20b">Shop</a>')).toEqual({ links: [], hosts: ['shop.example.com'] });
});
it.each([
  ['hidden', '<div hidden><a href="/login">x</a></div>'], ['transparent', '<a href="/login" style="opacity:0">x</a>'],
  ['without area', '<a href="/login" data-box="10,0"></a>'], ['off the page', '<a href="/login" data-box="-9999,40">x</a>'],
  ['declined', '<nav data-palladin-ignore="true"><a href="/login">x</a></nav>'], ['of another site', '<a href="https://example.net/login">x</a>'],
  ['insecure', '<a href="http://www.example.com/login">x</a>'], ['with a port', '<a href="https://www.example.com:8443/login">x</a>'],
])('ignores a link that is %s', (_name, html) => expect(links(html)).toEqual({ links: [], hosts: [] }));
it('counts an icon inside an anchor that has no box of its own', () => {
  expect(links('<a href="/login" data-box="10,0"><i data-box="10,24"></i></a>').links).toEqual(['https://www.example.com/login']);
});
