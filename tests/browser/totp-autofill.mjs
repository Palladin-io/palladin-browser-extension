import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import './crypto-core.mjs'
import * as crypto from '@palladin/crypto';
import { createCaptureApi, allowCaptureApi } from './capture-api.mjs';
import { openNativePopup } from './native-popup.mjs';
import { cacheBustContentLoaders } from '../../scripts/cache-bust-content-loaders.mjs';
import { readFileSync } from 'node:fs';

// Synthetic encrypted Entries and routed pages; no live account or real service.
const api = await createCaptureApi();
const profile = await mkdtemp(path.join(tmpdir(), 'palladin-totp-'));
let context, popup;
try {
  const vault = api.vaults[0];
  for (const [name, username, seed] of [['A synthetic login', 'first@example.test', 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'], ['B synthetic login', 'second@example.test', 'JBSWY3DPEHPK3PXP']]) {
  const entryId = randomUUID();
  const secret = { schema: 'palladin.member-secret.v1', entryType: 'credential', memberLabel: name,
    agentLabel: null, discoverable: false, description: null, icon: null, color: null, agentFieldAccess: { memberLabel: 'never', agentLabel: 'never', description: 'never', icon: 'never', color: 'never', entryType: 'never', 'credential.username': 'never', 'credential.password': 'never', 'credential.url': 'never', 'credential.urlDomain': 'never', 'credential.totp': 'never', notes: 'never' },
    content: { username, password: `synthetic-${name}-password`, url: 'https://totp.example.test/login',
      urlDomain: 'totp.example.test', totp: { secret: seed, algorithm: 'SHA1', digits: 6, period: 30, issuer: null, account: null }, notes: null, customFields: [] } };
  const material = await crypto.sealCanonicalEntry({ organizationId: vault.detail.organizationId, vaultId: vault.detail.id,
    entryId, revision: '1', vaultKeyVersion: 1, vdkVersion: 1, memberKeyGeneration: 1 }, secret, vault.vaultKey, vault.discoveryKey, 1);
  vault.entries.set(entryId, { ...material, id: entryId, organizationId: vault.detail.organizationId, vaultId: vault.detail.id,
    state: 'active', currentRevision: '1', memberIndexRevision: '1', currentKeyVersion: 1,
    agentDiscoveryRevision: null, agentDiscoveryRevisionHighWatermark: '0', deliveryPolicy: 'standard',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  }
  vault.detail.memberSequence = '3'; vault.detail.entryCount = 2;
  const extension = path.join(profile, 'dist/chromium');
  await promisify(execFile)(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', extension], {
    env: { ...process.env, PALLADIN_TARGET: 'chromium', PALLADIN_CHANNEL: 'production', VITE_API_URL: api.url, VITE_POSTHOG_KEY: '' }, maxBuffer: 4 * 1024 * 1024,
  });
  await allowCaptureApi(extension, api.url); cacheBustContentLoaders(profile, 'chromium');
  context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
    viewport: { width: 1200, height: 850 }, args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--remote-debugging-port=0'] });
  await context.route('https://totp.example.test/**', route => {
    const pagePath = new URL(route.request().url()).pathname;
    const content = pagePath === '/split-sms' ? `${'<input maxlength="1" autocomplete="one-time-code">'.repeat(5)}<input maxlength="1" autocomplete="one-time-code" aria-label="SMS code">`
      : pagePath === '/mutate' || pagePath === '/push' ? `<fieldset><legend>Authenticator code</legend>${'<input maxlength="1">'.repeat(6)}</fieldset><script>document.querySelector('input').addEventListener('input', () => { if (location.pathname === '/push') history.pushState({}, '', '/changed'); else document.querySelector('form').after(document.querySelector('fieldset')); }, { once: true });</script>`
      : pagePath === '/native' ? '<input autocomplete="username"><input type="password"><button>Sign in</button>'
      : pagePath === '/manual-spa' ? `<input autocomplete="username" value="old-user"><input type="password"><script>document.querySelector('input[type=password]').addEventListener('change', () => setTimeout(() => { document.querySelector('form').outerHTML = '<form><input autocomplete="one-time-code"></form>'; }, 0), { once: true });</script>`
      : pagePath === '/native-prefilled' ? '<input autocomplete="username" value="old-user"><input type="password" value="old-password"><input autocomplete="one-time-code"><button>Sign in</button>'
      : pagePath === '/prefilled' ? '<input autocomplete="username" value="old-user"><input type="password"><input autocomplete="one-time-code">'
      : pagePath === '/spa' ? '<input autocomplete="one-time-code">'
      : pagePath === '/identifier' ? '<input autocomplete="username"><button>Next</button>'
      : pagePath === '/password' ? '<input type="password"><button>Sign in</button>'
      : pagePath === '/split' ? `<fieldset><legend>Authenticator code</legend>${'<input maxlength="1">'.repeat(6)}</fieldset>`
      : pagePath === '/sms' ? 'Code sent by SMS<input autocomplete="one-time-code">'
      : pagePath === '/filled' ? '<input autocomplete="one-time-code" value="111111">'
      : `${pagePath === '/mfa' ? '' : '<input autocomplete="username"><input type="password">'}<input autocomplete="one-time-code">`;
    return route.fulfill({ contentType: 'text/html', body: `<style>input{display:block;width:400px;height:40px;margin:12px}</style><form onsubmit="event.preventDefault();if(location.pathname==='/native')location.assign('/mfa')">${content}</form>` });
  });
  // A related host for the saved totp.example.test Entries. Only the identifier
  // structure was observed (fixture README); the password and MFA stages are synthetic.
  const awsIdentifier = readFileSync('tests/fixtures/forms/aws-root-identifier-2026-11-22/page.html', 'utf8')
    .replace('<form ', '<form onsubmit="event.preventDefault()" ');
  await context.route('https://signin.example.test/**', route => {
    const pagePath = new URL(route.request().url()).pathname;
    const body = pagePath === '/identifier' ? awsIdentifier
      : pagePath === '/password' ? '<form onsubmit="event.preventDefault()"><label>Password<input type="password" autocomplete="current-password"></label><button type="submit">Sign in</button></form>'
      : '<form onsubmit="event.preventDefault()"><label>MFA code<input autocomplete="one-time-code"></label><button type="submit">Submit</button></form>';
    return route.fulfill({ contentType: 'text/html', body: `<style>input{display:block;width:400px;height:40px;margin:12px}</style>${body}` });
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  const onboarding = context.pages().find(page => page.url().includes('/onboarding/')) ?? await context.waitForEvent('page', { predicate: page => page.url().includes('/onboarding/') });
  await onboarding.close(); popup = await openNativePopup(worker, profile, extensionId);
  await popup.click('Continue to Palladin'); await popup.waitButton('Sign in');
  const configured = await popup.configureConnection({ name: 'Synthetic API', apiUrl: api.url, webUrl: api.url, allowHttp: true, sharedUnlockEnabled: false });
  assert.equal(configured.ok, true); await popup.fill('input[type="email"]', api.email);
  await popup.fill('input[type="password"]', api.password); await popup.click('Sign in'); await popup.waitText('A synthetic login');
  const page = await context.newPage(); await page.goto('https://totp.example.test/login');
  await page.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input[autocomplete="one-time-code"]').value), null, { timeout: 10000 });
  assert.equal(await page.locator('input[autocomplete="username"]').inputValue(), 'first@example.test');
  // Native popup selection replaces the earlier automatic account in this tab.
  const nativePage = await context.newPage(); await nativePage.goto('https://totp.example.test/native');
  await nativePage.waitForFunction(() => document.querySelector('input[type=password]').value !== '', null, { timeout: 10000 });
  assert.equal(await nativePage.locator('input[autocomplete="username"]').inputValue(), 'first@example.test');
  await nativePage.bringToFront(); popup.close(); popup = await openNativePopup(worker, profile, extensionId);
  await popup.click(/B synthetic login/); await popup.click('Log in');
  await nativePage.waitForURL('https://totp.example.test/mfa', { timeout: 10000 });
  await popup.dismiss(); popup = null;
  const nativeCodes = await Promise.all([-30000, 0, 30000].map(offset => crypto.generateTotp({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 }, Date.now() + offset)));
  await nativePage.waitForFunction(codes => codes.includes(document.querySelector('input').value), nativeCodes.map(item => item.code), { timeout: 10000 });
  await nativePage.close();
  const second = await context.newPage(); await second.goto('https://totp.example.test/login');
  await second.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input[autocomplete="one-time-code"]').value));
  await second.locator('input[autocomplete="username"]').fill('second@example.test');
  const cdp = await context.newCDPSession(second);
  const click = async name => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const node = (await cdp.send('Accessibility.getFullAXTree')).nodes.find(item => !item.ignored && item.role?.value === 'button' && item.name?.value?.startsWith(name));
      if (node) { if (name === 'B synthetic login' && process.env.PALLADIN_TOTP_SCREENSHOT) await second.screenshot({ path: process.env.PALLADIN_TOTP_SCREENSHOT });
        const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
        await second.mouse.click((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2); return; }
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    throw new Error(`Missing chooser control: ${name}`);
  };
  // Two launchers exist; target the OTP shield via its position with a native click.
  const otpRect = await second.locator('input[autocomplete="one-time-code"]').boundingBox();
  await second.mouse.click(otpRect.x + otpRect.width - 21, otpRect.y + 13);
  await click('B synthetic login');
  const now = Date.now();
  const secondCodes = await Promise.all([-30000, 0, 30000].map(offset => crypto.generateTotp({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 }, now + offset)));
  await second.waitForFunction(codes => codes.includes(document.querySelector('input[autocomplete="one-time-code"]').value), secondCodes.map(item => item.code), { timeout: 10000 });
  await page.goto('https://totp.example.test/password');
  await page.waitForFunction(() => document.querySelector('input').value !== '');
  assert.equal(await page.locator('input').evaluate(input => input.value === 'synthetic-A synthetic login-password'), true, 'first tab password retained its account');
  await page.goto('https://totp.example.test/mfa');
  await page.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input[autocomplete="one-time-code"]').value));
  const firstNow = Date.now();
  const firstCodes = await Promise.all([-30000, 0].map(offset => crypto.generateTotp({ secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 6, period: 30 }, firstNow + offset)));
  assert.equal(await page.locator('input').evaluate((input, codes) => codes.includes(input.value), firstCodes.map(item => item.code)), true, 'first tab kept its account');
  // The native popup can fill a combined prepopulated form without leaving it.
  const nativeCombined = await context.newPage(); await nativeCombined.goto('https://totp.example.test/native-prefilled');
  await nativeCombined.waitForTimeout(500);
  assert.equal(await nativeCombined.locator('input[autocomplete="one-time-code"]').inputValue(), '');
  await nativeCombined.bringToFront(); popup = await openNativePopup(worker, profile, extensionId);
  await popup.click(/B synthetic login/); await popup.click('Log in');
  const combinedNow = Date.now();
  const combinedCodes = await Promise.all([-30000, 0, 30000].map(offset => crypto.generateTotp({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 }, combinedNow + offset)));
  await nativeCombined.waitForFunction(codes => codes.includes(document.querySelector('input[autocomplete="one-time-code"]').value), combinedCodes.map(item => item.code), { timeout: 10000 });
  await popup.dismiss(); popup = null; await nativeCombined.close();
  // Existing username prevents passive credential fill; a closed-surface choice
  // must complete before the same-form OTP is selected.
  const prefilled = await context.newPage(); await prefilled.goto('https://totp.example.test/prefilled');
  await prefilled.waitForTimeout(500);
  assert.equal(await prefilled.locator('input[autocomplete="one-time-code"]').inputValue(), '');
  const preRect = await prefilled.locator('input[autocomplete="username"]').boundingBox();
  await prefilled.mouse.click(preRect.x + preRect.width - 21, preRect.y + 13);
  const preCdp = await context.newCDPSession(prefilled);
  let preChoice;
  for (let attempt = 0; attempt < 100 && !preChoice; attempt++) {
    preChoice = (await preCdp.send('Accessibility.getFullAXTree')).nodes.find(item => !item.ignored && item.role?.value === 'button' && item.name?.value?.startsWith('A synthetic login'));
    if (!preChoice) await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert(preChoice, 'manual credential chooser appears');
  const { model: preModel } = await preCdp.send('DOM.getBoxModel', { backendNodeId: preChoice.backendDOMNodeId });
  await prefilled.mouse.click((preModel.content[0] + preModel.content[4]) / 2, (preModel.content[1] + preModel.content[5]) / 2);
  await prefilled.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input[autocomplete="one-time-code"]').value), null, { timeout: 10000 });
  assert.equal(await prefilled.locator('input[autocomplete="username"]').inputValue(), 'first@example.test');
  await prefilled.close();
  // The page replaces the login stage after a real closed-surface credential choice.
  const manualSpa = await context.newPage(); await manualSpa.goto('https://totp.example.test/manual-spa');
  const manualRect = await manualSpa.locator('input[autocomplete="username"]').boundingBox();
  await manualSpa.mouse.click(manualRect.x + manualRect.width - 21, manualRect.y + 13);
  const manualCdp = await context.newCDPSession(manualSpa); let manualChoice;
  for (let attempt = 0; attempt < 100 && !manualChoice; attempt++) {
    manualChoice = (await manualCdp.send('Accessibility.getFullAXTree')).nodes.find(item => !item.ignored && item.role?.value === 'button' && item.name?.value?.startsWith('A synthetic login'));
    if (!manualChoice) await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert(manualChoice, 'manual SPA credential chooser appears');
  const { model: manualModel } = await manualCdp.send('DOM.getBoxModel', { backendNodeId: manualChoice.backendDOMNodeId });
  await manualSpa.mouse.click((manualModel.content[0] + manualModel.content[4]) / 2, (manualModel.content[1] + manualModel.content[5]) / 2);
  await manualSpa.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input[autocomplete="one-time-code"]')?.value ?? ''), null, { timeout: 10000 });
  await manualSpa.close();
  // The same input is emptied by a synthetic SPA transition and re-used at a new URL.
  const spa = await context.newPage(); await spa.goto('https://totp.example.test/spa');
  await spa.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input').value), null, { timeout: 10000 });
  await spa.waitForTimeout(500);
  await spa.evaluate(() => { document.querySelector('input').value = ''; history.pushState({}, '', '/spa-next'); });
  await spa.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input').value), null, { timeout: 10000 });
  await spa.close();
  const staged = await context.newPage(); await staged.goto('https://totp.example.test/identifier');
  await staged.waitForFunction(() => document.querySelector('input').value !== '', null, { timeout: 10000 });
  await staged.goto('https://totp.example.test/password');
  await staged.waitForFunction(() => document.querySelector('input').value !== '', null, { timeout: 10000 });
  await staged.goto('https://totp.example.test/mfa');
  await staged.waitForFunction(() => /^\d{6}$/.test(document.querySelector('input').value), null, { timeout: 10000 });
  // One explicit related-host choice continues through later stages in that tab only.
  const relatedFlow = await context.newPage(); await relatedFlow.goto('https://signin.example.test/identifier');
  await relatedFlow.waitForTimeout(800);
  assert.equal(await relatedFlow.locator('#resolving_input').inputValue(), '', 'related identifier is never filled passively');
  const idRect = await relatedFlow.locator('#resolving_input').boundingBox();
  await relatedFlow.mouse.click(idRect.x + idRect.width - 21, idRect.y + 13);
  const relatedCdp = await context.newCDPSession(relatedFlow); let relatedChoice;
  for (let attempt = 0; attempt < 100 && !relatedChoice; attempt++) {
    relatedChoice = (await relatedCdp.send('Accessibility.getFullAXTree')).nodes.find(item => !item.ignored && item.role?.value === 'button' && item.name?.value?.startsWith('B synthetic login'));
    if (!relatedChoice) await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert(relatedChoice, 'related chooser appears');
  const { model: relatedModel } = await relatedCdp.send('DOM.getBoxModel', { backendNodeId: relatedChoice.backendDOMNodeId });
  await relatedFlow.mouse.click((relatedModel.content[0] + relatedModel.content[4]) / 2, (relatedModel.content[1] + relatedModel.content[5]) / 2);
  await relatedFlow.waitForFunction(() => document.querySelector('#resolving_input').value === 'second@example.test', null, { timeout: 10000 });
  await relatedFlow.goto('https://signin.example.test/password');
  await relatedFlow.waitForFunction(() => document.querySelector('input[type=password]').value === 'synthetic-B synthetic login-password', null, { timeout: 10000 });
  await relatedFlow.goto('https://signin.example.test/mfa');
  const relatedNow = Date.now();
  const relatedCodes = await Promise.all([-30000, 0, 30000].map(offset => crypto.generateTotp({ secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 }, relatedNow + offset)));
  await relatedFlow.waitForFunction(codes => codes.includes(document.querySelector('input').value), relatedCodes.map(item => item.code), { timeout: 10000 });
  assert.equal(new URL(relatedFlow.url()).pathname, '/mfa', 'continuation never submits');
  const otherTab = await context.newPage(); await otherTab.goto('https://signin.example.test/password');
  await otherTab.waitForTimeout(800);
  assert.equal(await otherTab.locator('input[type=password]').inputValue(), '', 'another tab needs its own explicit choice');
  await otherTab.close(); await relatedFlow.close();
  for (const suffix of ['mutate', 'push']) {
    const stale = await context.newPage(); await stale.goto(`https://totp.example.test/${suffix}`);
    await stale.waitForFunction(() => document.querySelector('input').value !== '', null, { timeout: 10000 });
    await stale.waitForTimeout(300);
    assert.equal(await stale.locator('input').nth(1).inputValue(), '', 'changed scope or URL stops later digit');
    await stale.close();
  }
  const split = await context.newPage(); await split.goto('https://totp.example.test/split');
  await split.waitForFunction(() => [...document.querySelectorAll('input')].every(input => /^\d$/.test(input.value)));
  const splitSms = await context.newPage(); await splitSms.goto('https://totp.example.test/split-sms');
  await splitSms.waitForTimeout(800);
  assert.equal(await splitSms.locator('input').evaluateAll(inputs => inputs.every(input => input.value === '')), true, 'SMS-labelled split member blocks the group');
  await splitSms.close();
  for (const suffix of ['sms', 'filled']) {
    const negative = await context.newPage(); await negative.goto(`https://totp.example.test/${suffix}`);
    await negative.waitForTimeout(600);
    assert.equal(await negative.locator('input').inputValue(), suffix === 'filled' ? '111111' : '');
    await negative.close();
  }
  console.log('PASS: combined, navigation, tab isolation, related-host continuation, split and negative OTP fixtures');
} finally { popup?.close(); await context?.close(); await api.close(); await rm(profile, { recursive: true, force: true }); }
