// @vitest-environment jsdom
// @vitest-environment-options { "url": "https://www.example.com/" }
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OneClickCommand, OneClickResult } from '@shared/messaging/one-click';
import { startOneClick } from './one-click';

const FORM = '<form><input autocomplete="username"><input type="password" autocomplete="current-password"><button>Log in</button></form>';
const MENU = '<button aria-haspopup="menu">My account</button><p>Orders</p>';
const RUN = { runId: 'r1', vaultId: 'v1', entryId: 'e1', name: 'Example', username: 'ada', match: 'exact' as const, opened: false };
const LOGIN = 'https://www.example.com/login';

let controller: ReturnType<typeof startOneClick>;
let status: number;
let sent: OneClickCommand[];
let answer: (command: OneClickCommand) => OneClickResult;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  sent = []; status = 200; answer = () => ({ status: 'idle' });
  Object.assign(globalThis, { chrome: {
    runtime: { sendMessage: vi.fn(async (command: OneClickCommand) => {
      if (command.channel !== 'palladin.one-click.v1') return { ok: false };
      sent.push(command);
      return answer(command);
    }) },
    storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) }, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    i18n: { getUILanguage: () => 'en' },
  } });
  const box = { x: 10, y: 10, left: 10, top: 10, right: 210, bottom: 50, width: 200, height: 40, toJSON: () => ({}) };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(box);
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1_200);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(800);
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
  const hits = () => [...document.querySelectorAll('.g-captcha')];
  Object.defineProperties(document, { elementFromPoint: { configurable: true, value: () => hits()[0] ?? null }, elementsFromPoint: { configurable: true, value: hits } });
  Object.defineProperty(window.performance, 'getEntriesByType', { configurable: true, value: () => [{ responseStatus: status }] });
});
afterEach(() => { controller.stop(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.useRealTimers(); });

const start = (html: string) => { document.body.innerHTML = html; controller = startOneClick(document, 'a'.repeat(32), () => false); };
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const types = () => sent.map(({ type }) => type);
const proofs = () => sent.filter(({ type }) => type === 'signed-in' || type === 'settled');

describe('proof of a successful sign-in', () => {
  beforeEach(() => { answer = ({ type }) => type === 'resume' ? { status: 'idle', awaitsSignIn: true } : { status: 'idle' }; });

  it('accepts a sign-out control at once, also in a closed menu', async () => {
    start('<nav hidden><button>Log out</button></nav>');
    await pass(1_000);
    expect(proofs()).toMatchObject([{ type: 'signed-in' }]);
  });
  it('accepts a site that builds its account menu only on opening after the page settled, once', async () => {
    start(`${MENU}<a href="/orders">Orders</a>`);
    await pass(4_500);
    expect(proofs()).toEqual([]);
    await pass(20_000);
    expect(proofs()).toMatchObject([{ type: 'settled', links: ['https://www.example.com/orders'] }]);
  });
  it.each([
    ['the login form again', FORM], ['a rejected password with a message', `${MENU}<p role="alert">Wrong password</p>`],
    ['a password form it does not recognize', '<input type="password" autocomplete="new-password">'],
    ['an open authenticator step', '<form><label>Authenticator code<input maxlength="6" autocomplete="one-time-code"></label><button>Verify</button></form>'],
    ['a CAPTCHA', '<div class="g-captcha">check</div>'], ['a sign-in control', `${MENU}<a href="/x">Log in</a>`],
  ])('does not accept %s', async (_name, html) => {
    start(html);
    await pass(30_000);
    expect(proofs()).toEqual([]);
  });
  it.each([0, 403, 404, 500])('does not accept a settled page with HTTP status %i', async code => {
    status = code; start(MENU);
    await pass(30_000);
    expect(proofs()).toEqual([]);
  });
  it('does not accept a page with a link to the known login address', async () => {
    answer = ({ type }) => type === 'resume' ? { status: 'idle', awaitsSignIn: true, addressKnown: true }
      : type === 'links' ? { status: 'link', link: LOGIN } : { status: 'idle' };
    start('<a href="/login"><i></i></a>');
    await pass(30_000);
    expect(proofs()).toEqual([]);
  });
  it('keeps checking a page that is still loading', async () => {
    const ready = vi.spyOn(document, 'readyState', 'get').mockReturnValue('interactive');
    start(MENU);
    await pass(10_000);
    expect(proofs()).toEqual([]);
    ready.mockReturnValue('complete');
    await pass(7_000);
    expect(proofs()).toMatchObject([{ type: 'settled' }]);
  });
  it('starts over when the form returns before the page settled', async () => {
    start(MENU);
    await pass(3_000);
    document.body.innerHTML = FORM;
    await pass(3_000);
    document.body.innerHTML = MENU;
    await pass(4_500);
    expect(proofs()).toEqual([]);
    await pass(3_000);
    expect(proofs()).toMatchObject([{ type: 'settled' }]);
  });
  it('proves nothing when no sign-in was submitted', async () => {
    answer = () => ({ status: 'idle' });
    start(MENU);
    await pass(30_000);
    expect(proofs()).toEqual([]);
  });
});

describe('a run with a remembered address', () => {
  const run = (opened: boolean, granted: OneClickCommand['type'][] = []) => {
    answer = ({ type }) => type === 'resume' ? { status: 'run', run: { ...RUN, opened } } : { status: granted.includes(type) ? 'granted' : 'idle' };
  };
  const missed = () => sent.filter(({ type }) => type === 'address-missed');

  it('asks for the address before it clicks, and clicks when there is none', async () => {
    const click = vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(() => undefined);
    run(false, ['navigate']); start('<a href="/login">Log in</a>');
    await pass(2_000);
    expect(types()).toContain('navigate'); expect(types()).not.toContain('step');
    controller.stop(); sent = [];
    run(false, ['step']); start('<a href="/login">Log in</a>');
    await pass(2_000);
    expect(types().filter(type => type === 'navigate' || type === 'step')).toEqual(['navigate', 'step']);
    expect(click).toHaveBeenCalledTimes(1);
  });
  it('reports a missing page at once and then clicks its sign-in link', async () => {
    const click = vi.spyOn(HTMLElement.prototype, 'click').mockImplementation(() => undefined);
    status = 404; run(true, ['step', 'address-missed']); start('<a href="/login">Log in</a>');
    await pass(2_000);
    expect(missed()).toMatchObject([{ reason: 'not-found' }]);
    expect(types()).not.toContain('navigate');
    expect(click).toHaveBeenCalledTimes(1);
  });
  it('waits for a late form before it reports a page without one', async () => {
    run(true); start('<p>Welcome</p>');
    await pass(5_000);
    expect(missed()).toEqual([]);
    await pass(3_000);
    expect(missed()).toMatchObject([{ reason: 'no-form' }]);
  });
  it.each([
    ['a server error', 503, '<p>Later</p>'], ['an unknown status', 0, '<p>Later</p>'],
    ['a CAPTCHA', 200, '<div class="g-captcha">check</div>'], ['a signed-in page', 200, '<button>Log out</button>'],
  ])('does not blame the address for %s', async (_name, code, html) => {
    status = code; run(true); start(html);
    await pass(10_000);
    expect(missed()).toEqual([]);
  });
  it('does not blame the address without a network', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    run(true); start('<p>Later</p>');
    await pass(10_000);
    expect(missed()).toEqual([]);
  });
});
