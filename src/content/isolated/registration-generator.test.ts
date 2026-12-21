// @vitest-environment jsdom
import { expect, it } from 'vitest';
import en from '../../../tests/fixtures/forms/ted-synthetic/en.html?raw';
import pl from '../../../tests/fixtures/forms/ted-synthetic/pl.html?raw';
import { PasswordCaptureController } from './capture';
import { loginTargetFor } from './credential-form-analysis';
import { LiveLogin } from './agent-live-login';
import { createAgentInjectDomAccess } from './agent-inject';

const url = () => 'https://ted.example.test/register';

it.each(Object.entries({ pl, en }))('offers generation without a User or Agent login plan (%s)', (_, html) => {
  document.body.innerHTML = html;
  const capture = new PasswordCaptureController(document, url, 'synthetic');
  const agent = new LiveLogin(document, 'synthetic', url, () => true, createAgentInjectDomAccess(document));
  expect(agent.inspect(url())).toBeNull();
  for (const input of document.querySelectorAll('input')) expect(loginTargetFor(input)).toBeNull();
  capture.scan();
  const [first, repeat] = document.querySelectorAll<HTMLInputElement>('input[type=password]');
  expect(capture.candidateFor(first)?.kind).toBe('registration');
  repeat.value = 'typed';
  expect(capture.candidateFor(first)).toBeNull();
});

it.each([
  en.replace('Register', 'Sign in'),
  en.replace('Repeat password', 'Other password'),
  pl.replace('Hasło', 'Stare hasło'),
  pl.replace('name="repeat"', 'name="repeat" autocomplete="current-password"'),
  pl.replace('name="repeat"', 'name="repeat" form="other"') + '<form id="other"></form>',
  en.replace('name="repeat"', 'name="repeat" data-palladin-ignore="true"'),
])('rejects ambiguous or excluded registration pairs %#', html => {
  document.body.innerHTML = html;
  expect(new PasswordCaptureController(document, url, 'synthetic').scan()).toEqual([]);
});
