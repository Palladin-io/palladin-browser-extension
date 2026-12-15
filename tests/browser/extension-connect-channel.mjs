import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { arch, platform, tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { chromium } from 'playwright'

// The actual Chromium product artifact on a fresh install, against a synthetic panel
// page. No account, Identity service, token or key: the offer is the contract's
// golden vector, which is bound to another extension and panel and must be refused.
const protocol = 'palladin.extension-connect.v1'
const apiOrigin = 'http://localhost:5000'
const extension = path.resolve('dist/chromium')
const outputDirectory = path.resolve('test-results/extension-connect-channel')
const vectors = JSON.parse(await readFile(path.resolve('src/background/extension-connect/fixtures/extension-connect-v1.json'), 'utf8'))
const root = await mkdtemp(path.join(tmpdir(), 'palladin-extension-connect-'))
const servers = []
const checks = []
let context
try {
  await rm(outputDirectory, { recursive: true, force: true })
  await mkdir(outputDirectory, { recursive: true })
  const panel = await serve()
  const wrongPort = await serve()
  const build = spawnSync(process.execPath, ['scripts/run-vite-target.mjs', 'build', 'chromium'], {
    env: { ...process.env, VITE_API_URL: apiOrigin, VITE_WEB_APP_URL: panel, VITE_POSTHOG_KEY: '', VITE_SHARED_UNLOCK_ENVIRONMENTS: '[]' },
    encoding: 'utf8', timeout: 120000,
  })
  await writeFile(path.join(outputDirectory, 'build.log'), (build.stdout ?? '') + (build.stderr ?? ''))
  assert.equal(build.status, 0, 'Product artifact build must pass; inspect build.log')
  const manifest = JSON.parse(await readFile(path.join(extension, 'manifest.json'), 'utf8'))
  assert.deepEqual(manifest.externally_connectable.matches, ['<all_urls>'])
  assert(!manifest.permissions.includes('tabs'), 'extension connect must not add the tabs permission')

  context = await chromium.launchPersistentContext(path.join(root, 'profile'), { channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] })
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 20000 })
  const extensionId = new URL(worker.url()).host

  const page = await context.newPage()
  await page.goto(panel)
  await open(page, extensionId)
  await page.waitForTimeout(500)
  assert.deepEqual(await probe(page), { messages: [], disconnected: false })
  checks.push('tutorial-incomplete-port-stays-open-and-silent')

  const onboarding = await onboardingPage(extensionId)
  await onboarding.getByRole('button', { name: 'Continue' }).click()
  await onboarding.getByRole('button', { name: 'Continue' }).click()
  await onboarding.getByRole('button', { name: 'Finish setup' }).click()
  await page.waitForFunction(() => globalThis.connectProbe.messages.length > 0, null, { timeout: 15000 })
  const [request] = (await probe(page)).messages
  assert.deepEqual(Object.keys(request).sort(), ['connectNonce', 'recipientPublicKey', 'type'])
  assert.equal(request.type, 'request')
  assert.match(request.connectNonce, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(Buffer.from(request.recipientPublicKey, 'base64url').length, 1216)
  await onboarding.getByRole('status').filter({ hasText: 'Connecting to the panel' }).waitFor()
  await onboarding.screenshot({ path: path.join(outputDirectory, 'onboarding-connecting.png') })
  checks.push('tutorial-completion-sends-one-time-xwing-request-to-verified-panel')

  const second = await context.newPage()
  await second.goto(panel)
  await open(second, extensionId)
  await second.waitForTimeout(500)
  assert.deepEqual(await probe(second), { messages: [], disconnected: false })
  checks.push('second-port-silent-while-request-outstanding')

  await page.evaluate(offer => globalThis.connectProbe.port.postMessage(offer), vectors.positive.messages.offer)
  await page.waitForFunction(() => globalThis.connectProbe.disconnected, null, { timeout: 15000 })
  assert.deepEqual((await probe(page)).messages, [request])
  await onboarding.getByRole('alert').filter({ hasText: 'Could not connect to the panel' }).waitFor()
  await onboarding.screenshot({ path: path.join(outputDirectory, 'onboarding-failed.png') })
  assert.equal(await worker.evaluate(() => chrome.storage.local.get(null).then(items => Object.keys(items).some(key => key.includes('session')))), false)
  checks.push('offer-bound-to-another-extension-refused-without-ack-or-session')

  await onboarding.getByRole('button', { name: 'Try again' }).click()
  await second.waitForFunction(() => globalThis.connectProbe.messages.length > 0, null, { timeout: 15000 })
  const [retried] = (await probe(second)).messages
  assert.equal(retried.type, 'request')
  assert.notEqual(retried.connectNonce, request.connectNonce)
  assert.notEqual(retried.recipientPublicKey, request.recipientPublicKey)
  checks.push('try-again-uses-a-fresh-key-and-nonce')

  const wrong = await context.newPage()
  await wrong.goto(wrongPort)
  await open(wrong, extensionId)
  await wrong.waitForFunction(() => globalThis.connectProbe.disconnected, null, { timeout: 10000 })
  assert.deepEqual((await probe(wrong)).messages, [])
  checks.push('other-port-on-same-host-rejected')

  await page.reload()
  await page.evaluate(origin => { const frame = document.createElement('iframe'); frame.src = origin + '/frame'; document.body.append(frame) }, panel)
  const frame = await waitForFrame(page)
  await open(frame, extensionId)
  await frame.waitForFunction(() => globalThis.connectProbe.disconnected, null, { timeout: 10000 })
  assert.deepEqual((await probe(frame)).messages, [])
  checks.push('same-origin-subframe-rejected')

  const environment = await context.newPage()
  await environment.goto(panel)
  await open(environment, extensionId, { apiOrigin: 'https://api.other.example.test' })
  await environment.waitForFunction(() => globalThis.connectProbe.disconnected, null, { timeout: 10000 })
  assert.deepEqual((await probe(environment)).messages, [{ type: 'unavailable' }])
  checks.push('other-api-environment-answered-unavailable')

  const report = { scope: 'actual-unpacked-chromium-product-extension-connect-channel', observedAt: new Date().toISOString(),
    platform: platform(), arch: arch(), browser: context.browser()?.version(), containsUserData: false,
    verifiesIdentityRedeem: false, checks,
    limitations: 'Synthetic panel page; no Identity service, so redeem and session installation are covered by unit tests only.' }
  await writeFile(path.join(outputDirectory, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(`PASS: ${checks.length} extension connect channel checks on the actual Chromium artifact.`)
} finally {
  try { await context?.close() } finally {
    for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    await rm(root, { recursive: true, force: true })
  }
}

async function serve() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end('<!doctype html><title>Synthetic panel</title><body>Synthetic panel</body>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  return `http://localhost:${server.address().port}`
}

async function open(pageOrFrame, extensionId, overrides = {}) {
  await pageOrFrame.evaluate(({ extensionId, protocol, hello }) => {
    const port = chrome.runtime.connect(extensionId, { name: protocol })
    const state = { port, messages: [], disconnected: false }
    globalThis.connectProbe = state
    port.onMessage.addListener(message => state.messages.push(message))
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; state.disconnected = true })
    port.postMessage(hello)
  }, { extensionId, protocol, hello: { ...vectors.positive.messages.hello, apiOrigin, ...overrides } })
}

async function probe(pageOrFrame) {
  return pageOrFrame.evaluate(() => ({ messages: globalThis.connectProbe.messages, disconnected: globalThis.connectProbe.disconnected }))
}

async function onboardingPage(extensionId) {
  const url = `chrome-extension://${extensionId}/src/onboarding/index.html`
  const existing = context.pages().find(candidate => candidate.url() === url)
  if (existing) return existing
  const created = await context.newPage()
  await created.goto(url)
  return created
}

async function waitForFrame(page) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const frame = page.frames().find(candidate => candidate.url().endsWith('/frame'))
    if (frame) return frame
    await page.waitForTimeout(20)
  }
  throw new Error('Synthetic child frame did not load')
}
