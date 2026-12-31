// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://shop.example.test/payout"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FillRequestMessage, InlineAutofillCommand } from '@shared/messaging';
import type { SecretCaptureContentCommand } from '@shared/messaging/secret-capture';
import { isFillRequestMessage } from '@shared/messaging';
import { performFill } from './fill';
import { startInlineAutofill } from './inline-autofill';
import { isIbanField, typedBankAccount } from './iban-target';
import { startSecretCapture } from './secret-capture';

const IBAN = 'PL61109010140000071219812874';
const TYPED = 'PL61 1090 1014 0000 0712 1981 2874';
const documentId = 'a'.repeat(32);
const input = (selector = 'input') => document.querySelector<HTMLInputElement>(selector)!;

beforeEach(() => {
  Object.assign(globalThis, { chrome: { runtime: { sendMessage: vi.fn() }, storage: { local: { get: vi.fn(async () => ({})) }, onChanged: { addListener: vi.fn(), removeListener: vi.fn() } }, i18n: { getUILanguage: () => 'en' } } });
  Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive: true } });
});
afterEach(() => {
  vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren();
  Reflect.deleteProperty(navigator, 'userActivation');
  for (const host of document.querySelectorAll('palladin-autofill,palladin-capture')) host.remove();
});

describe('IBAN field', () => {
  it.each([
    ['<label for="a">Numer IBAN</label><input id="a">', true], ['<input name="payoutIban">', true], ['<input type="tel" placeholder="IBAN">', true],
    ['<input name="caliban">', false], ['<input name="iban" type="password">', false], ['<input name="iban" readonly>', false],
    ['<input name="iban" autocomplete="cc-number">', false], ['<div data-palladin-ignore="true"><input name="iban"></div>', false],
  ])('%s -> %s', (html, expected) => {
    document.body.innerHTML = html;
    expect(isIbanField(input())).toBe(expected);
  });
  it('reads the number and the only account holder of the same form', () => {
    document.body.innerHTML = `<form><input name="x" value="${TYPED}"><label>Właściciel konta<input value=" Ada Lovelace "></label></form><input name="accountHolder" value="Other">`;
    expect(typedBankAccount(input())).toEqual({ kind: 'bankAccount', iban: IBAN, accountHolder: 'Ada Lovelace' });
    input('form').insertAdjacentHTML('beforeend', '<input name="accountOwner" value="Second">');
    expect(typedBankAccount(input())).toEqual({ kind: 'bankAccount', iban: IBAN });
  });
  it('fills from the popup only an unambiguous empty field', () => {
    document.body.innerHTML = '<input name="iban"><input name="iban2" aria-label="IBAN">';
    const fields = [{ kind: 'iban' as const, value: IBAN }];
    expect(performFill(document, fields)).toEqual({ ok: false, reason: 'no-form' });
    input().value = 'typed';
    expect(performFill(document, fields)).toEqual({ ok: true });
    expect(input().value).toBe('typed');
    expect(input('[name=iban2]').value).toBe(IBAN);
    expect(performFill(document, fields)).toEqual({ ok: false, reason: 'no-form' });
  });
});

describe('saved accounts at an IBAN field', () => {
  const entry = { kind: 'bankAccount', vaultId: 'v', entryId: 'e', name: 'Main', username: 'PL61 •••• 2874', vaultName: 'Personal', urlDomain: 'shop.example.test', updatedAt: '1', match: 'exact' } as const;
  function open(html = '<form><input name="iban"><button>Send</button></form>', status: 'ready' | 'locked' = 'ready') {
    document.body.innerHTML = html;
    const roots: ShadowRoot[] = []; const attach = HTMLElement.prototype.attachShadow;
    vi.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function (this: HTMLElement, init) { const root = attach.call(this, init); roots.push(root); return root; });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 300, height: 40, top: 10, bottom: 50, left: 10, right: 310, x: 10, y: 10 } as DOMRect);
    const sent: InlineAutofillCommand[] = [];
    let deliver: (command: Extract<InlineAutofillCommand, { type: 'inline/fill' }>) => unknown = () => ({ ok: true, kind: 'fill', status: 'filled' });
    const subject = startInlineAutofill(document, documentId, async command => {
      sent.push(command);
      return command.type === 'inline/fill' ? deliver(command) : { ok: true, kind: 'suggestions', status, entries: status === 'ready' ? [entry] : [] };
    });
    const request = (loginTargetId: string, patch: Partial<FillRequestMessage> = {}): FillRequestMessage => ({ channel: 'palladin.fill/request', documentId, expectedOrigin: 'https://shop.example.test',
      expectedDomain: 'shop.example.test', submit: false, loginTargetId, intent: 'manual', fields: [{ kind: 'iban', value: IBAN }], ...patch });
    return { subject, sent, request, panel: () => roots[0]!.querySelector<HTMLElement>('.panel')!, onFill: (next: typeof deliver) => { deliver = next; } };
  }

  it('offers accounts on focus, fills only the chosen one and never submits', async () => {
    const view = open(); const submit = vi.fn((event: Event) => event.preventDefault());
    document.querySelector('form')!.addEventListener('submit', submit);
    await vi.waitFor(() => expect(document.querySelectorAll('palladin-autofill')).toHaveLength(1));
    expect(view.sent).toEqual([]);
    input().dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(view.panel().querySelector('.option')).not.toBeNull());
    expect(view.panel().textContent).toContain('PL61 •••• 2874 · Personal');
    expect(view.panel().querySelector('.submit-login')).toBeNull();
    expect(input().value).toBe('');
    view.onFill(command => {
      const message = view.request(command.loginTargetId);
      expect(isFillRequestMessage(message)).toBe(true);
      return { ok: true, kind: 'fill', status: view.subject.performFillRequest(message).ok ? 'filled' : 'blocked' };
    });
    view.panel().querySelector<HTMLButtonElement>('.option')!.click();
    await vi.waitFor(() => expect(input().value).toBe(IBAN));
    expect(view.sent.at(-1)).toMatchObject({ purpose: 'iban', intent: 'manual', scope: 'exact' });
    expect(submit).not.toHaveBeenCalled();
    view.subject.stop();
  });

  it('refuses a delivery nobody asked for, a replay, another origin and a field the user filled meanwhile', async () => {
    const view = open();
    expect(view.subject.performFillRequest(view.request('iban-1'))).toMatchObject({ ok: false });
    const outcomes: unknown[] = [];
    const choose = async (attempt: (id: string) => void) => {
      const count = outcomes.length;
      view.onFill(command => { attempt(command.loginTargetId); return { ok: true, kind: 'fill', status: 'blocked' }; });
      input().dispatchEvent(new Event('focus'));
      await vi.waitFor(() => expect(view.panel().querySelector('.option')).not.toBeNull());
      view.panel().querySelector<HTMLButtonElement>('.option')!.click();
      await vi.waitFor(() => expect(outcomes.length).toBeGreaterThan(count));
      await vi.waitFor(() => expect(view.panel().querySelector('.option')).toBeNull());
    };
    await choose(id => outcomes.push(view.subject.performFillRequest(view.request(id, { expectedOrigin: 'https://evil.example.test' }))));
    await choose(id => { view.subject.clearSessionState(); outcomes.push(view.subject.performFillRequest(view.request(id))); });
    await choose(id => { input().value = 'mine'; outcomes.push(view.subject.performFillRequest(view.request(id)), view.subject.performFillRequest(view.request(id))); });
    expect(outcomes).toEqual([{ ok: false, reason: 'target-changed' }, { ok: false, reason: 'target-changed' }, { ok: false, reason: 'no-form' }, { ok: false, reason: 'target-changed' }]);
    expect(input().value).toBe('mine');
    view.subject.stop();
  });

  it('stays out of a filled field and an embedded document', async () => {
    const view = open('<input name="iban" value="DE89">');
    input().dispatchEvent(new Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(view.sent).toEqual([]);
    view.subject.stop();
    vi.spyOn(window, 'top', 'get').mockReturnValue({} as Window);
    const framed = startInlineAutofill(document, documentId, vi.fn());
    expect(document.querySelectorAll('palladin-autofill')).toHaveLength(0);
    framed.stop();
  });
});

describe('IBAN typed on a page', () => {
  async function start(status: 'empty' | 'locked' = 'empty') {
    vi.useFakeTimers();
    document.body.innerHTML = '<form><input name="number"><input name="accountHolder"></form>';
    const events = new Map<string, EventListener>(); const add = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => { if (typeof listener === 'function' && !events.has(type)) events.set(type, listener); add(type, listener, options); });
    const sent: SecretCaptureContentCommand[] = [];
    const capture = startSecretCapture(document, 'local', { detect: () => [], url: () => 'https://shop.example.test/payout',
      send: async command => { sent.push(command); return { status }; } });
    await vi.advanceTimersByTimeAsync(400);
    return { capture, wait: () => vi.advanceTimersByTimeAsync(400),
      candidates: () => sent.flatMap(command => command.type === 'observe' ? [command.candidate] : []),
      type(value: string, selector = 'input', isTrusted = true) {
        input(selector).value = value;
        events.get('input')!({ type: 'input', isTrusted, target: input(selector) } as unknown as Event);
      } };
  }
  it('offers a complete number once typing pauses, and nothing for an incomplete or wrong one', async () => {
    const page = await start();
    page.type(TYPED.slice(0, 12)); await page.wait();
    page.type(TYPED.replace(/4$/, '5')); await page.wait();
    expect(page.candidates()).toEqual([]);
    page.type(TYPED); await page.wait();
    page.type('Ada', '[name=accountHolder]'); await page.wait();
    expect(page.candidates()).toEqual([{ kind: 'bankAccount', iban: IBAN }, { kind: 'bankAccount', iban: IBAN, accountHolder: 'Ada' }]);
    page.capture.stop();
  });
  it('never offers a number written by the page or by Palladin', async () => {
    const page = await start();
    page.type(IBAN, 'input', false); await page.wait();
    page.type('Ada', '[name=accountHolder]'); await page.wait();
    page.type('PL61'); await page.wait();
    page.type(IBAN, 'input', false); await page.wait();
    page.type('Ada L', '[name=accountHolder]'); await page.wait();
    expect(page.candidates()).toEqual([]);
    page.capture.stop();
  });
  it('drops a number the page changed before the pause ended, but accepts regrouping', async () => {
    const page = await start();
    page.type('PL61'); page.type(IBAN, 'input', false); await page.wait();
    page.type('PL61'); input('input').value = IBAN; await page.wait();
    page.type('Ada', '[name=accountHolder]'); await page.wait();
    expect(page.candidates()).toEqual([]);
    page.type(IBAN); page.type(TYPED, 'input', false); await page.wait();
    expect(page.candidates()).toEqual([{ kind: 'bankAccount', iban: IBAN, accountHolder: 'Ada' }]);
    page.capture.stop();
  });
  it('sends nothing while locked', async () => {
    const page = await start('locked');
    page.type(TYPED); await page.wait();
    expect(page.candidates()).toEqual([]);
    expect(document.querySelector('palladin-capture')).not.toBeNull();
    page.capture.stop();
  });
});
