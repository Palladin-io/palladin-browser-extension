import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright'
import { createCaptureApi, allowCaptureApi } from './capture-api.mjs'
import { openNativePopup } from './native-popup.mjs'
import { cacheBustContentLoaders } from '../../scripts/cache-bust-content-loaders.mjs'

// Synthetic pages and the published example IBAN; no live account or real service.
const IBAN = 'PL61109010140000071219812874'
const api = await createCaptureApi()
const profile = await mkdtemp(path.join(tmpdir(), 'palladin-bank-'))
const artifacts = path.resolve('test-results/bank-account')
await mkdir(artifacts, { recursive: true })
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const wait = async (check, label, timeout = 12000) => {
  const end = Date.now() + timeout
  while (Date.now() < end) { const value = await check(); if (value) return value; await pause(75) }
  throw Error(`Acceptance timeout: ${label}`)
}
let context, popup
try {
  const extension = path.join(profile, 'dist/chromium')
  await promisify(execFile)(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', extension], {
    env: { ...process.env, PALLADIN_TARGET: 'chromium', PALLADIN_CHANNEL: 'production', VITE_API_URL: api.url, VITE_POSTHOG_KEY: '' }, maxBuffer: 4 * 1024 * 1024 })
  await allowCaptureApi(extension, api.url); cacheBustContentLoaders(profile, 'chromium')
  context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: { width: 1200, height: 850 }, locale: 'en-US',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--remote-debugging-port=0'] })
  const form = '<style>input{display:block;width:400px;height:40px;margin:12px}</style><form onsubmit="event.preventDefault();window.submitted=true"><label>IBAN<input name="iban"></label><label>Account holder<input name="holder"></label><button>Send</button></form>'
  await context.route('https://**/*', route => route.fulfill({ contentType: 'text/html',
    body: new URL(route.request().url()).pathname === '/embedding' ? '<iframe src="https://payout.example.test/form" width="600" height="300"></iframe>' : form }))
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
  const extensionId = new URL(worker.url()).host
  await (await wait(() => context.pages().find(page => page.url().includes('/onboarding/')), 'onboarding page')).close()
  await worker.evaluate(() => chrome.storage.local.set({ 'palladin.ui.preferences': { language: 'en', theme: 'light' } }))
  popup = await openNativePopup(worker, profile, extensionId)
  await popup.waitButton('Sign in')
  assert.equal((await popup.configureConnection({ name: 'Synthetic API', apiUrl: api.url, webUrl: api.url, allowHttp: true, sharedUnlockEnabled: false })).ok, true)
  await popup.fill('input[type="email"]', api.email); await popup.fill('input[type="password"]', api.password)
  await popup.click('Sign in'); await popup.waitText('No entries yet.'); await popup.dismiss(); popup = null

  const visit = async target => {
    const page = await context.newPage(); await page.goto(target); await page.bringToFront()
    const cdp = await context.newCDPSession(page)
    const find = async name => (await cdp.send('Accessibility.getFullAXTree')).nodes.find(node => !node.ignored && node.role?.value === 'button' && node.name?.value?.startsWith(name))
    const click = name => wait(async () => {
      const node = await find(name); if (!node) return false
      try {
        const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId })
        await page.mouse.click((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2); return true
      } catch { return false }
    }, `button ${name}`)
    return { page, find, click }
  }

  const first = await visit('https://payout.example.test/form')
  await wait(() => first.page.locator('palladin-autofill').count(), 'launcher at the IBAN field')
  await first.page.evaluate(iban => { const input = document.querySelector('[name=iban]'); input.value = iban; input.dispatchEvent(new Event('input', { bubbles: true })) }, IBAN)
  await pause(1200)
  assert.equal(await first.find('Review'), undefined, 'a number written by the page is not offered')
  await first.page.locator('[name=iban]').fill('')
  await first.page.locator('[name=holder]').pressSequentially('Ada Lovelace')
  await first.page.locator('[name=iban]').pressSequentially('PL61 1090 1014 0000 0712 1981 2875')
  await pause(1200)
  assert.equal(await first.find('Review'), undefined, 'a wrong checksum is not offered')
  await first.page.keyboard.press('Backspace'); await first.page.keyboard.type('4')
  await wait(() => first.find('Review'), 'save prompt')
  await pause(700); await first.page.screenshot({ path: path.join(artifacts, 'notice-light.png') })
  assert.equal(api.writes.length, 0)
  await first.click('Review')
  const frame = await wait(() => first.page.frames().find(item => item.url().includes('/capture-review/')), 'review frame')
  await frame.locator('.capture-review[data-stage="review"]').waitFor(); await pause(800)
  assert.equal(await frame.getByLabel('IBAN', { exact: true }).inputValue(), 'PL61 1090 1014 0000 0712 1981 2874')
  await first.page.screenshot({ path: path.join(artifacts, 'review-light.png') })
  await frame.getByRole('button', { name: 'More', exact: true }).click()
  assert.equal(await frame.getByLabel('Account holder').inputValue(), 'Ada Lovelace')
  await pause(500); await first.page.screenshot({ path: path.join(artifacts, 'review-more-light.png') })
  await frame.getByRole('button', { name: /^Save/ }).click()
  await wait(() => api.writes.length === 1, 'encrypted write')
  const [write] = api.writes; const secret = await api.decrypt(write)
  assert.equal(secret.entryType, 'bankAccount'); assert.equal(secret.discoverable, false)
  assert.deepEqual([secret.content.iban, secret.content.accountHolder], [IBAN, 'Ada Lovelace'])
  assert.deepEqual([...new Set(Object.values(secret.agentFieldAccess))], ['never'])
  assert(!JSON.stringify(write.request).includes(IBAN), 'only ciphertext leaves the browser')
  await frame.getByRole('button', { name: 'Done', exact: true }).waitFor()
  await first.page.screenshot({ path: path.join(artifacts, 'saved-light.png') })
  assert.equal(await first.page.evaluate(() => window.submitted), undefined)
  console.log('PASS: typed IBAN is offered once valid and saved encrypted')

  const second = await visit('https://other-shop.example.test/form')
  await wait(() => second.page.locator('palladin-autofill').count(), 'launcher on another site')
  await pause(600)
  assert.equal(await second.page.locator('[name=iban]').inputValue(), '', 'nothing is filled without a choice')
  await second.page.locator('[name=iban]').click()
  await wait(() => second.find(secret.memberLabel), 'saved account')
  await pause(700); await second.page.screenshot({ path: path.join(artifacts, 'field-light.png') })
  await second.click(secret.memberLabel)
  await second.page.waitForFunction(iban => document.querySelector('[name=iban]').value === iban, IBAN)
  await pause(1200)
  assert.equal(await second.find('Review'), undefined, 'a filled account is not offered for saving')
  assert.equal(await second.page.evaluate(() => window.submitted), undefined)
  assert.equal(await second.page.locator('[name=holder]').inputValue(), '')
  console.log('PASS: saved account fills another site only after a choice, without submit')

  const embedding = await visit('https://embedding.example.test/embedding')
  const child = embedding.page.frameLocator('iframe')
  await child.locator('[name=iban]').click(); await pause(900)
  assert.equal(await child.locator('palladin-autofill').count(), 0)
  const insecure = await context.newPage()
  await context.route('http://insecure.example.test/**', route => route.fulfill({ contentType: 'text/html', body: form }))
  await insecure.goto('http://insecure.example.test/form'); await insecure.locator('[name=iban]').click(); await pause(900)
  assert.equal(await insecure.locator('palladin-autofill').count(), 0)
  assert.equal(api.writes.length, 1); assert.deepEqual(api.errors, [])
  console.log('PASS: embedded and HTTP pages get no suggestions')
} finally {
  popup?.close(); await context?.close(); await api.close(); await rm(profile, { recursive: true, force: true })
}
