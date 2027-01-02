// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://idmsa.apple.com/appleauth/auth/signin"}
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentInjectForm } from '@shared/messaging';
import type { DeferredFillMessage } from '@shared/messaging/agent-deferred';
import { loginTargetFor } from './credential-form-analysis';
import { LiveLogin } from './agent-live-login';
import { isVisibleScopeHint } from './login-controls';
const html = readFileSync('tests/fixtures/forms/apple-id-2026-10-02/page.html', 'utf8');
const url = 'https://idmsa.apple.com/appleauth/auth/signin';
let live: LiveLogin | undefined;
afterEach(() => { live?.clear(); document.body.replaceChildren(); });
it('prepares only the identifier in the observed form-less Apple first stage', () => {
  document.body.innerHTML = html;
  live = new LiveLogin(document, 'd'.repeat(32), () => url, () => true, { isVisible: isVisibleScopeHint });
  expect(live.inspect(url)?.steps[0]?.fields.map(field => field.entryFieldId)).toEqual(['credential.username']);
});
it.each(['no-password', 'new-password', 'competing-action', 'extra-field', 'hidden-action', 'transparent-action'])('rejects %s in a form-less identifier scope', mutation => {
  document.body.innerHTML = html;
  if (mutation === 'hidden-action') document.querySelector<HTMLElement>('#sign-in')!.style.display = 'none';
  if (mutation === 'transparent-action') document.querySelector<HTMLElement>('#sign-in')!.style.opacity = '0';
  if (mutation === 'no-password') document.querySelector('#password_text_field')!.remove();
  if (mutation === 'new-password') document.querySelector('#password_text_field')!.setAttribute('autocomplete', 'new-password');
  if (mutation === 'competing-action') document.querySelector('#sign-in')!.after(document.querySelector('#sign-in')!.cloneNode(true));
  if (mutation === 'extra-field') document.querySelector('#account_name_text_field')!.after(document.createElement('input'));
  live = new LiveLogin(document, 'd'.repeat(32), () => url, () => true, { isVisible: isVisibleScopeHint });
  expect(live.inspect(url)).toBeNull();
});

it('keeps the user adapter identifier-only on the same Apple specimen', () => {
  document.body.innerHTML = html;
  const username = document.querySelector<HTMLInputElement>('#account_name_text_field')!;
  const target = loginTargetFor(username);
  expect(target?.username).toBe(username);
  expect(target?.password).toBeNull();
});
// Synthetic next stage on the observed structure; not observed Apple behavior.
it('continues to a form-less password stage while comparing the carried identifier', () => {
  document.body.innerHTML = html;
  document.querySelector('#sign_in_form')!.classList.remove('hide-password');
  document.querySelector<HTMLElement>('.password .form-cell-wrapper')!.style.height = '40px';
  const username = document.querySelector<HTMLInputElement>('#account_name_text_field')!;
  username.value = 'synthetic@example.test'; username.readOnly = true;
  const button = document.querySelector<HTMLButtonElement>('#sign-in')!;
  button.textContent = 'Zaloguj się'; button.disabled = true;
  live = new LiveLogin(document, 'd'.repeat(32), () => url, () => true, { isVisible: isVisibleScopeHint });
  expect(live.inspect(url)?.steps[0]?.fields.map(field => field.entryFieldId)).toEqual(['credential.username', 'credential.password']);
});

// The new frame path must not pair a password with a changed account identity.
it('refuses the password when the carried Apple identifier no longer matches the authorized username', async () => {
  document.body.innerHTML = html;
  document.querySelector('#sign_in_form')!.classList.remove('hide-password');
  document.querySelector<HTMLElement>('.password .form-cell-wrapper')!.style.height = '40px';
  const username = document.querySelector<HTMLInputElement>('#account_name_text_field')!;
  username.value = 'synthetic@example.test'; username.readOnly = true;
  live = new LiveLogin(document, 'd'.repeat(32), () => url, () => true, { isVisible: isVisibleScopeHint });
  const plan = live.inspect(url)!;
  expect(plan).not.toBeNull();
  username.value = 'different@example.test';
  const response = await live.fillDeferred({ channel: 'palladin.agent-live/deferred-fill', pendingId: 'a'.repeat(32),
    documentId: 'd'.repeat(32), expectedDomain: 'idmsa.apple.com', form: plan, expiresAt: Date.now() + 1000,
    requireExistingUsername: true, values: [{ entryFieldId: 'credential.username', value: 'synthetic@example.test' },
      { entryFieldId: 'credential.password', value: 'Synthetic-only-password!42' }] });
  expect(response.ok).toBe(false);
  expect(document.querySelector<HTMLInputElement>('#password_text_field')!.value).toBe('');
});

const passwordStep = readFileSync('tests/fixtures/forms/apple-account-2026-11-23/password.html', 'utf8');
const USERNAME = 'synthetic@example.test';
const PASSWORD = 'Synthetic-only-password!42';
function observedPasswordStep() {
  document.body.innerHTML = passwordStep;
  const username = document.querySelector<HTMLInputElement>('#account_name_text_field')!;
  const password = document.querySelector<HTMLInputElement>('#password_text_field')!;
  const action = document.querySelector<HTMLButtonElement>('#sign-in')!;
  username.value = USERNAME;
  const clicked = vi.fn(); action.addEventListener('click', clicked);
  live = new LiveLogin(document, 'd'.repeat(32), () => url, () => true, { isVisible: isVisibleScopeHint });
  return { username, password, action, clicked, live };
}
function fillMessage(form: AgentInjectForm): DeferredFillMessage {
  return { channel: 'palladin.agent-live/deferred-fill', pendingId: 'a'.repeat(32), documentId: 'd'.repeat(32),
    expectedDomain: 'idmsa.apple.com', form, expiresAt: Date.now() + 10_000,
    values: [{ entryFieldId: 'credential.username', value: USERNAME }, { entryFieldId: 'credential.password', value: PASSWORD }] };
}

it('fills the observed password step beside its editable account identifier, then submits once', async () => {
  const { username, password, clicked, live } = observedPasswordStep();
  const edited = vi.fn(); username.addEventListener('input', edited);
  const probe = live.probe(url);
  expect(probe.outcome).toBe('ready');
  if (probe.outcome !== 'ready') return;
  expect(probe.form.steps[0]!.fields.map(field => field.entryFieldId)).toEqual(['credential.username', 'credential.password']);
  const filled = await live.fillDeferred(fillMessage(probe.form));
  expect(filled.ok).toBe(true);
  expect(password.value).toBe(PASSWORD);
  expect(edited).not.toHaveBeenCalled();
  expect(clicked).not.toHaveBeenCalled();
  if (!filled.ok) return;
  expect(live.commitDeferred({ channel: 'palladin.agent-live/deferred-commit', expectedDomain: 'idmsa.apple.com',
    submitReady: filled.submitReady, expiresAt: Date.now() + 10_000 }).ok).toBe(true);
  expect(clicked).toHaveBeenCalledOnce();
});

it.each(['different-account', 'empty-account', 'prefilled-password', 'replaced-identifier'])('releases no password on the observed step with %s', async mutation => {
  const { username, password, clicked, live } = observedPasswordStep();
  const plan = live.inspect(url)!;
  expect(plan).not.toBeNull();
  if (mutation === 'different-account') username.value = 'different@example.test';
  if (mutation === 'empty-account') username.value = '';
  if (mutation === 'prefilled-password') password.value = 'page-value';
  if (mutation === 'replaced-identifier') {
    const copy = username.cloneNode(true) as HTMLInputElement; copy.value = USERNAME; username.replaceWith(copy);
  }
  expect((await live.fillDeferred(fillMessage(plan))).ok).toBe(false);
  expect(password.value).toBe(mutation === 'prefilled-password' ? 'page-value' : '');
  expect(clicked).not.toHaveBeenCalled();
});

it('does not submit when the editable account changes after the password was written', async () => {
  const { username, password, clicked, live } = observedPasswordStep();
  const filled = await live.fillDeferred(fillMessage(live.inspect(url)!));
  expect(filled.ok).toBe(true);
  if (!filled.ok) return;
  username.value = 'different@example.test';
  expect(live.commitDeferred({ channel: 'palladin.agent-live/deferred-commit', expectedDomain: 'idmsa.apple.com',
    submitReady: filled.submitReady, expiresAt: Date.now() + 10_000 }).ok).toBe(false);
  expect(password.value).toBe('');
  expect(clicked).not.toHaveBeenCalled();
});

it.each(['extra-field', 'competing-action'])('rejects the observed password step with %s', mutation => {
  const { username, action, live } = observedPasswordStep();
  if (mutation === 'extra-field') username.after(document.createElement('input'));
  if (mutation === 'competing-action') action.after(action.cloneNode(true));
  expect(live.inspect(url)).toBeNull();
});

it.each([null, 'off'])('still compares the detector-bound account when its autocomplete is %s', async autocomplete => {
  const { username, password, clicked, live } = observedPasswordStep();
  if (autocomplete === null) username.removeAttribute('autocomplete'); else username.setAttribute('autocomplete', autocomplete);
  username.value = 'different@example.test';
  const plan = live.inspect(url)!;
  expect(plan.steps[0]!.fields.map(field => field.entryFieldId)).toEqual(['credential.username', 'credential.password']);
  expect((await live.fillDeferred(fillMessage(plan))).ok).toBe(false);
  expect(password.value).toBe('');
  expect(clicked).not.toHaveBeenCalled();
});

it.each(['discovery', 'fill', 'commit'])('rejects an extra field beside the inner scope before %s', async moment => {
  const { password, clicked, live } = observedPasswordStep();
  const addField = () => document.querySelector('#sign_in_form')!.append(document.createElement('input'));
  if (moment === 'discovery') { addField(); expect(live.inspect(url)).toBeNull(); return; }
  const plan = live.inspect(url)!;
  if (moment === 'fill') addField();
  const filled = await live.fillDeferred(fillMessage(plan));
  expect(filled.ok).toBe(moment === 'commit');
  if (filled.ok) {
    addField();
    expect(live.commitDeferred({ channel: 'palladin.agent-live/deferred-commit', expectedDomain: 'idmsa.apple.com',
      submitReady: filled.submitReady, expiresAt: Date.now() + 10_000 }).ok).toBe(false);
  }
  expect(password.value).toBe('');
  expect(clicked).not.toHaveBeenCalled();
});
