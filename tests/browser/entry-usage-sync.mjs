import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import './crypto-core.mjs'
import * as crypto from '@palladin/crypto';
import { createCaptureApi, allowCaptureApi } from './capture-api.mjs';
import { openNativePopup } from './native-popup.mjs';
import { cacheBustContentLoaders } from '../../scripts/cache-bust-content-loaders.mjs';

// Two separate Chromium profiles with the built extension share one synthetic account and API.
const api = await createCaptureApi();
const root = await mkdtemp(path.join(tmpdir(), 'palladin-entry-usage-'));
const host = 'accounts.example.test', ids = {};
const form = '<form method="post" action="/home"><input name="u" autocomplete="username"><input name="p" type="password" autocomplete="current-password"><button>Log in</button></form>';
const contexts = [];
const until = async (check, label) => {
  for (const end = Date.now() + 20_000; Date.now() < end;) { if (await check()) return; await new Promise(done => setTimeout(done, 100)); }
  throw new Error(`timed out: ${label}`);
};

async function browser(name) {
  const profile = path.join(root, name), extension = path.join(profile, 'dist/chromium');
  await cp(path.join(root, 'dist/chromium'), extension, { recursive: true });
  const context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, locale: 'en-US',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--remote-debugging-port=0'] });
  contexts.push(context);
  await context.route('https://**/*', route => route.fulfill({ contentType: 'text/html',
    body: new URL(route.request().url()).pathname === '/home' ? '<h1>Signed in</h1><button>Sign out</button>' : form }));
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const isOnboarding = page => page.url().includes('/onboarding/');
  await (context.pages().find(isOnboarding) ?? await context.waitForEvent('page', { predicate: isOnboarding })).close();
  const popup = await openNativePopup(worker, profile, new URL(worker.url()).host);
  await popup.waitButton('Sign in');
  assert.equal((await popup.configureConnection({ name: 'Synthetic API', apiUrl: api.url, webUrl: api.url, allowHttp: true, sharedUnlockEnabled: false })).ok, true);
  await popup.fill('input[type="email"]', api.email); await popup.fill('input[type="password"]', api.password);
  await popup.click('Sign in'); await popup.waitText('Alpha'); await popup.dismiss();
  const page = await context.newPage();
  await page.goto(`https://${host}/`);
  const username = page.locator('[name=u]');
  await until(async () => await username.inputValue() !== '' && await page.locator('[name=p]').inputValue() !== '', `${name} autofill`);
  return { page, worker, username };
}

try {
  const vault = api.vaults[0];
  for (const label of ['Alpha', 'Zulu']) {
    const entryId = ids[label] = randomUUID();
    const secret = { schema: 'palladin.member-secret.v1', entryType: 'credential', memberLabel: label,
      agentLabel: null, discoverable: false, description: null, icon: null, color: null, agentFieldAccess: { memberLabel: 'never', agentLabel: 'never', description: 'never', icon: 'never', color: 'never',
        entryType: 'never', 'credential.username': 'never', 'credential.password': 'never', 'credential.url': 'never',
        'credential.urlDomain': 'never', 'credential.totp': 'never', notes: 'never' },
      content: { username: label, password: `Synthetic-${label}`, url: `https://${host}/`, urlDomain: host, totp: null, notes: null, customFields: [] } };
    const material = await crypto.sealCanonicalEntry({ organizationId: vault.detail.organizationId, vaultId: vault.detail.id, entryId,
      revision: '1', vaultKeyVersion: 1, vdkVersion: 1, memberKeyGeneration: 1 }, secret, vault.vaultKey, vault.discoveryKey, 1);
    vault.entries.set(entryId, { ...material, id: entryId, organizationId: vault.detail.organizationId, vaultId: vault.detail.id,
      state: 'active', currentRevision: '1', memberIndexRevision: '1', currentKeyVersion: 1, agentDiscoveryRevision: null,
      agentDiscoveryRevisionHighWatermark: '0', deliveryPolicy: 'standard', createdAt: new Date().toISOString(), createdBy: api.userId, updatedAt: new Date().toISOString(), updatedBy: api.userId });
  }
  vault.detail.memberSequence = '3'; vault.detail.entryCount = 2;
  const built = path.join(root, 'dist/chromium');
  await promisify(execFile)(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', built], {
    env: { ...process.env, PALLADIN_TARGET: 'chromium', PALLADIN_CHANNEL: 'production', VITE_API_URL: api.url, VITE_POSTHOG_KEY: '' }, maxBuffer: 4 * 1024 * 1024 });
  await allowCaptureApi(built, api.url); cacheBustContentLoaders(root, 'chromium');

  const first = await browser('first');
  assert.equal(await first.username.inputValue(), 'Alpha', 'no use yet: name order');
  await first.username.fill('Zulu'); await first.page.locator('[name=p]').fill('Synthetic-Zulu');
  await first.page.getByRole('button', { name: 'Log in' }).click();
  await first.page.getByText('Signed in').waitFor();
  // The sign-in is recognized on the page that follows it, so a person has to see that page for a moment.
  await first.page.waitForTimeout(3_000);
  const reopened = async () => { await first.page.goto(`https://${host}/`); await new Promise(done => setTimeout(done, 1_000)); return first.username.inputValue(); };
  await until(async () => await reopened() === 'Zulu', 'hand-typed account becomes first');
  console.log('PASS: an account typed by hand is filled first on the next visit');

  const uploads = () => api.requests.filter(request => request === 'PUT /api/account/entry-usage').length;
  assert.equal(uploads(), 0, 'a sign-in itself uploads nothing');
  const stored = await first.worker.evaluate(async () => JSON.stringify(await chrome.storage.local.get('palladin.entry-usage.v1')));
  assert(stored.includes('payload'));
  await first.worker.evaluate(() => chrome.alarms.create('palladin.sync', { when: Date.now() }));
  await until(() => api.entryUsage.revision === 1, 'batched upload');
  for (const text of [stored, atob(api.entryUsage.payload.replaceAll('-', '+').replaceAll('_', '/'))]) {
    for (const value of [...Object.values(ids), vault.detail.id, host, 'Zulu']) assert(!text.includes(value), 'stored document is sealed');
  }
  console.log('PASS: browser storage and the server hold only a sealed document, uploaded in a batch');
  await contexts[0].close();

  const second = await browser('second');
  assert.equal(await second.username.inputValue(), 'Zulu', 'first autofill in a new browser');
  console.log('PASS: a new browser fills the account last used in the previous one');
} finally {
  await Promise.all(contexts.map(context => context.close().catch(() => undefined)));
  await api.close();
  await rm(root, { recursive: true, force: true });
}
