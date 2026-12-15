// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PasskeyNotice, type PasskeyNoticeEvents } from './passkey-notice';

const accepts = vi.hoisted(() => ({ value: true }));
vi.mock('./closed-surface', async original => {
  const actual = await original<typeof import('./closed-surface')>();
  return { createClosedSurface: (...args: Parameters<typeof actual.createClosedSurface>) => ({ ...actual.createClosedSurface(...args), acceptsAction: () => accepts.value }) };
});

const passkeys = ['alice-dev', 'alice@northwind.example'].map((account, index) => ({ vaultId: 'vault', entryId: `entry-${index}`, name: 'GitHub', account, vaultName: 'Development' }));
let root: ShadowRoot;
let now = 0;
beforeEach(() => {
  accepts.value = true; now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const native = Element.prototype.attachShadow;
  vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    expect(init.mode).toBe('closed');
    root = native.call(this, init);
    return root;
  });
});
afterEach(() => { document.querySelector('palladin-capture')?.remove(); vi.restoreAllMocks(); });

function setup(overrides: Partial<PasskeyNoticeEvents> = {}) {
  const events = { signIn: vi.fn(async () => {}), unlock: vi.fn(async () => true), anotherDevice: vi.fn(), ...overrides };
  const notice = new PasskeyNotice(document, events);
  notice.setAppearance('en', 'light');
  return { notice, events };
}
const button = (text: string) => [...root.querySelectorAll('button')].find(item => item.textContent?.includes(text))!;

it('shows nothing when no passkey matches', () => {
  const { notice, events } = setup();
  notice.showSignIn('github.com', []);
  expect(document.querySelector('palladin-capture')).toBeNull();
  expect(events.anotherDevice).not.toHaveBeenCalled();
});

it('signs in with the chosen passkey after one click, but not with a click already in progress', async () => {
  const { notice, events } = setup();
  notice.showSignIn('github.com', passkeys);
  button('alice@northwind.example').click();
  expect(events.signIn).not.toHaveBeenCalled();
  now = 600;
  button('alice@northwind.example').click();
  expect(events.signIn).toHaveBeenCalledExactlyOnceWith(passkeys[1]);
  await vi.waitFor(() => expect(document.querySelector('palladin-capture')).toBeNull());
  expect(events.anotherDevice).not.toHaveBeenCalled();
});

it('ignores clicks the closed surface rejects', () => {
  const { notice, events } = setup();
  notice.showSignIn('github.com', passkeys.slice(0, 1));
  now = 600; accepts.value = false;
  button('Sign in').click();
  expect(events.signIn).not.toHaveBeenCalled();
});

it.each(['one', 'several', 'locked', 'save-locked'] as const)('hands the request to the browser in one click (%s)', state => {
  const { notice, events } = setup();
  if (state === 'one' || state === 'several') notice.showSignIn('github.com', state === 'one' ? passkeys.slice(0, 1) : passkeys);
  else notice.showLocked(state === 'locked' ? 'sign-in' : 'save');
  now = 600;
  button('Use another device').click();
  expect(events.anotherDevice).toHaveBeenCalledOnce();
  expect(document.querySelector('palladin-capture')).toBeNull();
});

it('points to the toolbar when the popup cannot open', async () => {
  const { notice } = setup({ unlock: vi.fn(async () => false) });
  notice.showLocked('sign-in');
  now = 600;
  button('Unlock Palladin').click();
  await vi.waitFor(() => expect(root.querySelector('[role=alert]')?.textContent).toContain('toolbar'));
});
