import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createCaptureApi, allowCaptureApi } from './capture-api.mjs'
import { openNativePopup, attachNativePopup } from './native-popup.mjs'
import { cacheBustContentLoaders } from '../../scripts/cache-bust-content-loaders.mjs'
import { validateBuiltManifest } from '../../scripts/validate-built-manifest.mjs'

// Real-Chromium acceptance for remembering federated sign-in methods. Provider
// origins are synthetic Playwright-routed documents with the real provider host
// names; no real provider account, token, cookie or callback is involved.
const { chromium } = await import(process.env.PALLADIN_PLAYWRIGHT_MODULE ?? 'playwright')
const api = await createCaptureApi()
const profile = await mkdtemp(path.join(tmpdir(), 'palladin-signin-browser-'))
const OAUTH_SECRETS = ['oauth-code-secret', 'oauth-state-secret', 'oauth-nonce-secret']
const SERVICE = 'https://app.example.test'
const googleAuthorize = `https://accounts.google.com/o/oauth2/v2/auth?client_id=synthetic-client&redirect_uri=${encodeURIComponent(`${SERVICE}/callback`)}&state=oauth-state-secret&nonce=oauth-nonce-secret`
// A client-side routed service rewrites its address after the OAuth return without loading a new document.
// The second host's tab URL is visible to the extension, as it is after a toolbar click grants activeTab.
const SPA_HOSTS = ['spa.example.test', 'visible-spa.example.test']
const spaAuthorize = (host) => googleAuthorize.replace(encodeURIComponent(SERVICE), encodeURIComponent(`https://${host}`))
const githubAuthorize = 'https://github.com/login/oauth/authorize?client_id=synthetic-client&state=oauth-state-secret'
let context
let popup
await mkdir(path.resolve('test-results/federated-signin'), { recursive: true })

function page(url) {
  const html = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${url.hostname}</title></head><body>${body}</body></html>`
  if (url.hostname === 'app.example.test' && url.pathname === '/login') return html(`
    <h1>Synthetic service</h1>
    <p><a href="${googleAuthorize.replaceAll('&', '&amp;')}">Continue with Google</a></p>
    <p><button type="button" onclick="window.open('${githubAuthorize}', 'oauth', 'width=520,height=640')">Continue with GitHub</button></p>`)
  if (url.hostname === 'app.example.test') return html('<h1>Signed in to synthetic service</h1>')
  if (SPA_HOSTS.includes(url.hostname) && url.pathname === '/login') return html(`
    <p><a href="${spaAuthorize(url.hostname).replaceAll('&', '&amp;')}">Continue with Google</a></p>`)
  if (SPA_HOSTS.includes(url.hostname)) return html(`<h1>Synthetic workspace</h1>
    <script>history.replaceState(null, '', '/workspace/team/active')</script>`)
  if (url.hostname === 'accounts.google.com') return html(`
    <h1>Synthetic Google authorization</h1>
    <form onsubmit="event.preventDefault()"><label for="identifier">Email or phone</label>
      <input id="identifier" name="identifier" type="email" autocomplete="username"><button type="submit">Next</button></form>
    <p><a href="${new URL(url.searchParams.get('redirect_uri')).origin}/callback?code=oauth-code-secret&amp;state=oauth-state-secret">Allow</a></p>
    <p><a href="${SERVICE}/callback?error=access_denied&amp;state=oauth-state-secret">Cancel</a></p>`)
  if (url.hostname === 'github.com') return html(`
    <h1>Synthetic GitHub authorization</h1>
    <p><a href="${SERVICE}/callback?code=oauth-code-secret&amp;state=oauth-state-secret">Authorize</a></p>`)
  return null
}

try {
  await api.addCredential({ label: 'Alpha Google', username: 'alice@gmail.example', password: 'Synthetic-google-1!', urlDomain: 'accounts.google.com' })
  const workGoogle = await api.addCredential({ label: 'Beta Google', username: 'work@corp.example', password: 'Synthetic-google-2!', urlDomain: 'accounts.google.com' })

  const extension = path.join(profile, 'dist/chromium')
  await promisify(execFile)(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', extension], {
    env: { ...process.env, PALLADIN_TARGET: 'chromium', PALLADIN_CHANNEL: 'production', VITE_API_URL: api.url, VITE_POSTHOG_KEY: '' },
    maxBuffer: 4 * 1024 * 1024,
  })
  cacheBustContentLoaders(profile, 'chromium')
  validateBuiltManifest(profile, 'chromium')
  await allowCaptureApi(extension, api.url)
  await allowCaptureApi(extension, `https://${SPA_HOSTS[1]}`)
  context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
    viewport: { width: 1200, height: 850 }, locale: 'en-US',
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--remote-debugging-port=0'] })
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 20000 })
  const extensionId = new URL(worker.url()).host
  await context.route('https://**/*', async (route) => {
    const body = page(new URL(route.request().url()))
    return body === null ? route.abort() : route.fulfill({ contentType: 'text/html', body })
  })
  const onboarding = context.pages().find((candidate) => candidate.url().includes('/onboarding/'))
    ?? await context.waitForEvent('page', { predicate: (candidate) => candidate.url().includes('/onboarding/') })
  await onboarding.close()
  popup = await openNativePopup(worker, profile, extensionId)
  await popup.waitButton('Sign in')
  assert.equal((await popup.configureConnection({ name: 'Synthetic sign-in API', apiUrl: api.url,
    webUrl: api.url, allowHttp: true, sharedUnlockEnabled: false })).ok, true)
  await popup.fill('input[type="email"]', api.email)
  await popup.fill('input[type="password"]', api.password)
  await popup.click('Sign in')
  await popup.waitText('Alpha Google')
  console.log('PASS: popup sign-in and unlock with seeded synthetic Credentials')

  const tab = await context.newPage()
  const surfaceTools = async (target) => {
    const cdp = await context.newCDPSession(target)
    const ax = async () => (await cdp.send('Accessibility.getFullAXTree')).nodes.filter((node) => !node.ignored)
    const find = async (role, name) => (await ax()).find((node) => node.role?.value === role
      && (name instanceof RegExp ? name.test(node.name?.value ?? '') : node.name?.value === name))
    const wait = async (check, label, timeout = 15000) => {
      const end = Date.now() + timeout
      while (Date.now() < end) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)) }
      const visible = (await ax()).filter((node) => ['button', 'radio', 'region', 'StaticText'].includes(node.role?.value))
        .map((node) => `${node.role.value}:${node.name?.value ?? ''}`).slice(-40).join(' | ')
      throw new Error(`Browser acceptance timed out: ${label}; surface: ${visible}; API: ${api.requests.slice(-8).join(', ')}`)
    }
    const click = async (role, name) => {
      await wait(() => find(role, name), String(name))
      // The closed surface ignores actions for 500 ms after it appears (anti-clickjacking).
      await target.waitForTimeout(600)
      const node = await find(role, name)
      const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId })
      await target.mouse.click((model.content[0] + model.content[4]) / 2, (model.content[1] + model.content[5]) / 2)
    }
    return { find, wait, click }
  }
  const ui = await surfaceTools(tab)
  const openReview = async () => {
    await popup?.dismiss().catch(() => undefined)
    popup = null
    // Native-editor coverage opens the toolbar; page Review opens the inline
    // editor, covered separately by inline-capture-matrix.
    await ui.wait(() => ui.find('button', 'Review'), 'capture notice before native toolbar review')
    // bringToFront activates a tab but may leave the OAuth popup window focused.
    await worker.evaluate(async () => {
      const windows = await chrome.windows.getAll({ windowTypes: ['normal'] })
      if (windows.length !== 1) throw new Error('Expected one synthetic normal browser window')
      await chrome.windows.update(windows[0].id, { focused: true })
      await chrome.action.openPopup({ windowId: windows[0].id })
    })
    popup = await attachNativePopup(profile, extensionId)
    await popup.waitButton('Review')
    const writesBeforeReview = api.writes.length
    await popup.click('Review')
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(api.writes.length, writesBeforeReview, 'Opening native review must never save')
    await popup.waitButton('Save')
  }
  // The review opens on the default destination; another Entry is chosen explicitly from the Dismiss menu.
  const reviewEntry = async (name, menuItem) => {
    if (!name.test(await popup.captureIdentityName())) {
      await popup.click('More dismiss options')
      await popup.click(menuItem, 'menuitem')
    }
    await ui.wait(async () => name.test(await popup.captureIdentityName()), 'reviewed destination Entry')
  }
  const noSurface = async () => {
    await tab.waitForTimeout(1500)
    assert.equal(await tab.locator('palladin-capture').count(), 0, 'No sign-in surface expected')
  }
  const assertNoOAuthValues = (value, label) => {
    const text = JSON.stringify(value)
    for (const secret of OAUTH_SECRETS) assert(!text.includes(secret), `${label} must not contain ${secret}`)
  }

  // Cancellation: an OAuth error return never asks to remember anything.
  await tab.goto(`${SERVICE}/login`)
  await tab.getByRole('link', { name: 'Continue with Google' }).click()
  await tab.waitForURL(/accounts\.google\.com/)
  await tab.getByRole('link', { name: 'Cancel' }).click()
  await tab.waitForURL(/error=access_denied/)
  await noSurface()
  console.log('PASS: denied/cancelled provider return produces no prompt and no write')

  // Routing inside the returned document must not swallow the page notice or its review.
  await popup.dismiss().catch(() => undefined)
  popup = null
  for (const host of SPA_HOSTS) {
    const writesBeforeRouted = api.writes.length
    await tab.goto(`https://${host}/login`)
    await tab.getByRole('link', { name: 'Continue with Google' }).click()
    await tab.waitForURL(/accounts\.google\.com/)
    await tab.getByRole('link', { name: 'Allow' }).click()
    await tab.waitForURL(`https://${host}/workspace/team/active`)
    await ui.wait(() => ui.find('region', 'Remember sign-in method'), 'page notice after client-side routing')
    await ui.click('button', 'Review')
    await ui.wait(() => tab.frames().some((frame) => frame.url().includes('/capture-review/')), 'inline review after client-side routing')
    const review = tab.frames().find((frame) => frame.url().includes('/capture-review/'))
    await review.locator('.capture-review[data-stage="review"]').waitFor({ timeout: 15000 })
    await tab.waitForTimeout(800)
    assert.equal(api.writes.length, writesBeforeRouted, 'Notice and review never save on their own')
    await tab.evaluate(() => history.pushState(null, '', '/workspace/team/backlog'))
    await tab.waitForTimeout(600)
    await review.getByRole('combobox', { name: 'Which Google account did you use?' }).click()
    await review.getByRole('option', { name: /work@corp\.example/ }).click()
    await review.getByRole('button', { name: 'Save', exact: true }).click({ timeout: 10000 })
    await ui.wait(() => api.writes.length === writesBeforeRouted + 1, 'encrypted create from the routed page')
    assert.equal((await api.decrypt(api.writes.at(-1))).content.urlDomain, host)
    console.log(`PASS: a client-side routed return shows the page notice and saves from its inline review (${host})`)
  }

  // Same-tab success: explicit account and target are required, nothing is guessed.
  const writesBefore = api.writes.length
  await tab.goto(`${SERVICE}/login`)
  await tab.getByRole('link', { name: 'Continue with Google' }).click()
  await tab.waitForURL(/accounts\.google\.com/)
  await tab.getByRole('link', { name: 'Allow' }).click()
  await tab.waitForURL(/callback\?code=/)
  await ui.wait(async () => await ui.find('region', 'Remember sign-in method') && await ui.find('StaticText', 'Google'), 'remember prompt')
  assert.equal(await ui.find('radio', /work@corp\.example/), undefined, 'Page notice must not expose account choices')
  await openReview()
  await popup.click('Which Google account did you use?', 'combobox')
  await popup.click(/work@corp\.example/, 'option')
  assert.equal(await popup.hasText('New entry · Personal'), true, 'Without a service login the review creates a Personal Entry')
  assert.equal(api.writes.length, writesBefore, 'Choosing a provider account is not a mutation')
  await popup.click('Save')
  await ui.wait(() => api.writes.length === writesBefore + 1, 'encrypted create')
  const created = api.writes.at(-1)
  const createdSecret = await api.decrypt(created)
  assert.equal(created.action, 'created')
  assert.deepEqual({ username: createdSecret.content.username, password: createdSecret.content.password,
    urlDomain: createdSecret.content.urlDomain }, { username: '', password: '', urlDomain: 'app.example.test' })
  const field = createdSecret.content.customFields.find((candidate) => candidate.type === 'palladin.signin.v2')
  assert.deepEqual(field.value, { provider: 'google', account: 'work@corp.example',
    entry: { vaultId: workGoogle.vaultId, entryId: workGoogle.entryId } })
  assert.equal(createdSecret.agentFieldAccess[field.id], 'discovery', 'Discoverable Credential exposes provider + Entry to Agents')
  assert.notEqual(created.request.agentDiscovery, null)
  assertNoOAuthValues(created.request, 'Encrypted create request')
  assert(!JSON.stringify(created.request).includes('work@corp.example'), 'Provider account travels only encrypted')
  console.log('PASS: same-tab Google round trip remembered the chosen account with its discoverable provider Entry reference')

  // Next visit: suggestion requires a click, Palladin clicks the unique page
  // button and ranks the chosen provider account for automatic identifier fill.
  await tab.waitForTimeout(1500)
  const requestsBeforeSuggestion = api.requests.length
  await tab.goto(`${SERVICE}/login`)
  await ui.wait(() => ui.find('region', 'Sign in with a remembered account'), 'remembered suggestion')
  assert.deepEqual(api.requests.slice(requestsBeforeSuggestion).filter((request) => request.includes('/entries/')), [],
    'Showing suggestions reads only the local encrypted cache')
  assert(tab.url().startsWith(`${SERVICE}/login`), 'A suggestion never navigates on its own')
  await ui.click('button', /Google · work@corp\.example/)
  await tab.waitForURL(/accounts\.google\.com/)
  await ui.wait(async () => (await tab.locator('#identifier').inputValue()) === 'work@corp.example',
    'chosen provider account filled instead of name-sorted Alpha')
  const writesBeforeReturn = api.writes.length
  await tab.getByRole('link', { name: 'Allow' }).click()
  await tab.waitForURL(/callback\?code=/)
  await noSurface()
  assert.equal(api.writes.length, writesBeforeReturn)
  console.log('PASS: explicit suggestion choice opened Google, ranked the chosen account and did not re-prompt')

  const existing = await api.addCredential({ label: 'Synthetic service', username: 'alice', password: 'Synthetic-service-password!', urlDomain: 'app.example.test' })
  popup?.close()
  popup = await openNativePopup(worker, profile, extensionId)
  await popup.click('Lock')
  await popup.waitButton('Unlock')
  await popup.fill('input[type="password"]', api.password)
  await popup.click('Unlock')
  await popup.waitText('Synthetic service')
  await popup.dismiss()
  popup = null

  // Popup flow from the opener tab, updating the existing service account.
  await tab.goto(`${SERVICE}/login`)
  await ui.wait(() => ui.find('region', 'Sign in with a remembered account'), 'suggestion before popup')
  await ui.click('button', 'Dismiss sign-in suggestion')
  const [oauthPopup] = await Promise.all([context.waitForEvent('page'), tab.getByRole('button', { name: 'Continue with GitHub' }).click()])
  await oauthPopup.waitForURL(/github\.com/)
  await oauthPopup.getByRole('link', { name: 'Authorize' }).click()
  await oauthPopup.waitForURL(/callback\?code=/)
  await tab.bringToFront()
  await ui.wait(async () => await ui.find('region', 'Remember sign-in method') && await ui.find('StaticText', 'GitHub'), 'popup prompt in opener tab')
  await openReview()
  await popup.click('Which GitHub account did you use?', 'combobox')
  await popup.click("Don't specify an account", 'option')
  await reviewEntry(/^Synthetic service \(alice\)$/, /^Add to Synthetic service \(alice\)/)
  const writesBeforeUpdate = api.writes.length
  await popup.click('Save')
  await ui.wait(() => api.writes.length === writesBeforeUpdate + 1, 'encrypted update')
  const updated = api.writes.at(-1)
  assert.equal(updated.entryId, existing.entryId)
  const updatedSecret = await api.decrypt(updated)
  assert.equal(updatedSecret.content.password, 'Synthetic-service-password!')
  assert.deepEqual(updatedSecret.content.customFields.find((candidate) => candidate.type === 'palladin.signin.v2').value,
    { provider: 'github', account: null, entry: null })
  assertNoOAuthValues(updated.request, 'Encrypted update request')
  await oauthPopup.close()
  console.log('PASS: popup GitHub flow prompted only in the opener tab and updated the chosen existing account')

  await tab.goto(`${SERVICE}/login`)
  await ui.wait(() => ui.find('region', 'Sign in with a remembered account'), 'suggestion before second Google account')
  await ui.click('button', 'Dismiss sign-in suggestion')
  await tab.getByRole('link', { name: 'Continue with Google' }).click()
  await tab.waitForURL(/accounts\.google\.com/)
  await tab.getByRole('link', { name: 'Allow' }).click()
  await tab.waitForURL(/callback\?code=/)
  await ui.wait(async () => await ui.find('region', 'Remember sign-in method') && await ui.find('StaticText', 'Google'), 'second Google account confirmation')
  await openReview()
  await popup.click('Which Google account did you use?', 'combobox')
  await popup.click(/alice@gmail\.example/, 'option')
  await reviewEntry(/^app\.example\.test$/, /^Add to app\.example\.test /)
  const writesBeforeSecond = api.writes.length
  await popup.click('Save')
  await ui.wait(() => api.writes.length === writesBeforeSecond + 1, 'second Google method encrypted update')
  const secondWrite = api.writes.at(-1)
  assert.equal(secondWrite.entryId, created.entryId)
  const secondSecret = await api.decrypt(secondWrite)
  const methods = secondSecret.content.customFields.filter(method => method.type === 'palladin.signin.v2')
  assert.equal(methods.length, 2)
  assert.deepEqual(methods[0], field, 'First method and exact stable ID survive capture append')
  assert.equal(methods[1].value.account, 'alice@gmail.example')
  const discovery = await api.decryptDiscovery(secondWrite)
  const disclosed = JSON.parse(discovery.fields.find(value => value.id === 'signInMethods').value)
  assert.deepEqual(disclosed.methods.map(method => method.id), methods.map(method => method.id).sort())
  assert(disclosed.methods.every(method => method.provider === 'google'))
  assert(!JSON.stringify(discovery).includes('work@corp.example'))
  assert(!JSON.stringify(discovery).includes('alice@gmail.example'))
  assert.equal(discovery.fields.some(value => value.id === 'signIn'), false)
  console.log('PASS: capture appended same-provider account, preserving stable ID and both methods in sealed MemberSecret and redacted AgentDiscovery')

  await popup.dismiss().catch(() => undefined)
  popup = await openNativePopup(worker, profile, extensionId)
  await popup.click('Add entry')
  await popup.fill('.entry-form input[autocomplete=off]', 'Synthetic OAuth only')
  for (const account of ['first@synthetic.test', 'Zoe\u0308@synthetic.test']) {
    await popup.click('Add a sign-in method')
    assert(await popup.hasButton('Google'))
    assert(await popup.hasButton('GitHub'))
    await popup.click('Google')
    if (account === 'first@synthetic.test') await popup.screenshot(path.resolve('test-results/federated-signin/methods-editor.png'))
    await popup.fill('.sign-in-method-form input[type=text]', account)
    await popup.click('Save')
    await popup.waitText(account.normalize('NFC'))
  }
  await popup.screenshot(path.resolve('test-results/federated-signin/methods-create.png'))
  const writesBeforeManual = api.writes.length
  await popup.click('Save entry')
  await popup.waitText('Entry saved securely')
  assert.equal(api.writes.length, writesBeforeManual + 1)
  const manual = await api.decrypt(api.writes.at(-1))
  assert.equal(manual.content.username, '')
  assert.equal(manual.content.password, '')
  assert.deepEqual(manual.content.customFields.filter(field => field.type === 'palladin.signin.v2').map(field => field.value.account),
    ['first@synthetic.test', 'Zoë@synthetic.test'])
  console.log('PASS: native popup created an OAuth-only Login with two same-provider methods')

  const storage = await worker.evaluate(async () => ({ local: await chrome.storage.local.get(null), session: await chrome.storage.session.get(null) }))
  assertNoOAuthValues(storage, 'Extension storage')
  assert(!JSON.stringify(storage).includes('work@corp.example'), 'Provider account is not stored outside the encrypted Vault')
  assert.deepEqual(api.errors, [])
  console.log('PASS: extension storage contains no OAuth values or plaintext provider account')
} catch (error) {
  await popup?.screenshot(path.resolve('test-results/federated-signin/failure-popup.png')).catch(() => undefined)
  console.error('Synthetic provider paths:', api.requests.slice(-12).join(', '))
  throw error
} finally {
  try { await popup?.close?.() } catch { /* The native popup may already be gone. */ }
  await context?.close().catch(() => undefined)
  await api.close()
  await rm(profile, { recursive: true, force: true })
}
