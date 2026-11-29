import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

// Chrome's real action popup is not exposed as a Playwright Page. Drive its native CDP target.
export function openNativePopup(worker, profile, extensionId) {
  return connectNativeSurface(worker, profile, extensionId, 'popup')
}

export function attachNativePopup(profile, extensionId) {
  return connectNativeSurface(null, profile, extensionId, 'popup', true)
}

// Attach only after the actual popup button has opened the browser-owned panel.
export function attachNativeSidePanel(profile, extensionId) {
  return connectNativeSurface(null, profile, extensionId, 'side-panel')
}

async function connectNativeSurface(worker, profile, extensionId, surface, attachOnly = false) {
  const [port, endpoint] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n')
  const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`)
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
  let serial = 0
  const calls = new Map()
  socket.onclose = () => {
    for (const call of calls.values()) {
      clearTimeout(call.timer)
      call.reject(new Error('Browser protocol socket closed'))
    }
    calls.clear()
  }
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const call = calls.get(message.id)
    if (!call) return
    calls.delete(message.id)
    clearTimeout(call.timer)
    if (message.error) call.reject(new Error(`Browser protocol error: ${message.error.code} (${call.method})`))
    else call.resolve(message.result)
  }
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('Browser protocol socket closed')); return }
    const id = ++serial
    const timer = setTimeout(() => { calls.delete(id); reject(new Error(`Browser protocol timeout: ${method}`)) }, 15000)
    calls.set(id, { resolve, reject, timer, method })
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  const popupUrl = `chrome-extension://${extensionId}/src/${surface}/index.html`
  let target = (await send('Target.getTargets')).targetInfos.find((target) => target.url === popupUrl)
  if (!target && (surface === 'side-panel' || attachOnly)) {
    // The UI action is asynchronous; observe its target without replaying it.
    const deadline = Date.now() + 10_000
    while (!target && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
      target = (await send('Target.getTargets')).targetInfos.find(info => info.url === popupUrl)
    }
  }
  if (!target && surface === 'popup' && !attachOnly) {
    try {
      if (worker) await worker.evaluate(() => chrome.action.openPopup())
      else {
        // After a browser-controlled stop/start, Playwright may retain its old
        // Worker wrapper. Attach the actual current browser target instead.
        const background = (await send('Target.getTargets')).targetInfos.find(info =>
          info.type === 'service_worker' && info.url.startsWith(`chrome-extension://${extensionId}/`))
        if (!background) throw new Error('Native extension worker target missing')
        const attached = await send('Target.attachToTarget', { targetId: background.targetId, flatten: true })
        try {
          const opened = await send('Runtime.evaluate', { expression: 'chrome.action.openPopup()', awaitPromise: true }, attached.sessionId)
          if (opened.exceptionDetails) throw new Error('Native extension popup could not open')
        } finally { await send('Target.detachFromTarget', { sessionId: attached.sessionId }) }
      }
    }
    catch (error) { socket.close(); throw error }
    target = (await send('Target.getTargets')).targetInfos.find((target) => target.url === popupUrl)
  }
  if (!target) { socket.close(); throw new Error('Native extension surface did not open') }
  const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  const command = (method, params) => send(method, params, sessionId)
  const wait = async (read, label, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const result = await read()
      if (result) return result
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`Native popup timeout: ${label}`)
  }
  const evaluate = async (expression) => (await command('Runtime.evaluate', { expression, returnByValue: true })).result.value
  if (surface === 'side-panel') {
    try {
      const { result, exceptionDetails } = await command('Runtime.evaluate', {
        expression: `(async () => (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] }))
          .some(context => context.documentUrl === location.href && context.documentUrl === ${JSON.stringify(popupUrl)}))()`,
        awaitPromise: true, returnByValue: true,
      })
      assert(!exceptionDetails && result.value === true, 'Browser must identify the actual native side-panel context')
    } catch (error) { socket.close(); throw error }
  }
  const nextFrames = () => command('Runtime.evaluate', { awaitPromise: true,
    expression: 'new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 100) })' })
  // A point measured while the layout still moves (an expanding section, a floating
  // list placed after its first paint) can hit a neighbouring control and change state.
  const settledPoint = async (backendNodeId) => {
    let previous = null
    for (let frame = 0; frame < 20; frame++) {
      const { model } = await command('DOM.getBoxModel', { backendNodeId })
      const point = { x: Math.round((model.content[0] + model.content[4]) / 2), y: Math.round((model.content[1] + model.content[5]) / 2) }
      if (previous?.x === point.x && previous.y === point.y) return point
      previous = point
      await nextFrames()
    }
    return null
  }
  const pointHitsNode = async (backendNodeId, point) => {
    const hit = await command('DOM.getNodeForLocation', { ...point, includeUserAgentShadowDOM: false })
    const [target, top] = await Promise.all([backendNodeId, hit.backendNodeId].map(id => command('DOM.resolveNode', { backendNodeId: id })))
    try {
      const { result } = await command('Runtime.callFunctionOn', { objectId: target.object.objectId, returnByValue: true,
        arguments: [{ objectId: top.object.objectId }], functionDeclaration: 'function(top) { return this === top || this.contains(top) }' })
      return result.value === true
    } finally {
      for (const { object } of [target, top]) try { await command('Runtime.releaseObject', { objectId: object.objectId }) } catch { /* target closed */ }
    }
  }
  /** Dispatches a click only at a settled point that hits the node; false means nothing was dispatched. */
  const clickNode = async (backendNodeId) => {
    let point
    try {
      await command('DOM.scrollIntoViewIfNeeded', { backendNodeId })
      point = await settledPoint(backendNodeId)
      if (point === null || !await pointHitsNode(backendNodeId, point)) return false
    } catch (error) {
      // The node was replaced before any input was dispatched; the caller looks it up again.
      if (String(error?.message).includes('-32000')) return false
      throw error
    }
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
    return true
  }
  // React may replace a button between AX lookup and pointer dispatch. Observe
  // the actual trusted click on that exact node; never replay an observed click
  // or replace the product callback with a runtime/session command.
  const clickButton = async (backendNodeId) => {
    const { object } = await command('DOM.resolveNode', { backendNodeId })
    if (!object.objectId) return false
    const objectId = object.objectId
    try {
      await command('Runtime.callFunctionOn', { objectId, functionDeclaration: `function() {
        const state = { observed: false, trusted: false, handler: null };
        state.handler = event => { state.observed = true; state.trusted = event.isTrusted; };
        this.__palladinTestClick = state;
        this.addEventListener('click', state.handler, { capture: true, once: true });
      }` })
      await clickNode(backendNodeId)
      const result = await command('Runtime.callFunctionOn', { objectId, returnByValue: true,
        functionDeclaration: 'function() { const s = this.__palladinTestClick; return { observed: s?.observed === true, trusted: s?.trusted === true }; }' })
      if (result.result.value?.observed && !result.result.value.trusted) throw new Error('Untrusted native popup click')
      return result.result.value?.observed === true
    } finally {
      try {
        await command('Runtime.callFunctionOn', { objectId, functionDeclaration: `function() {
          const state = this.__palladinTestClick;
          if (state) this.removeEventListener('click', state.handler, true);
          delete this.__palladinTestClick;
        }` })
      } catch { /* The real action may close its popup document. */ }
      try { await command('Runtime.releaseObject', { objectId }) } catch { /* target closed */ }
    }
  }
  let movement = 0
  return {
    async openSidePanelForCompatibilityTest() {
      const result = await command('Runtime.evaluate', { expression: '(async () => { const [tab] = await chrome.tabs.query({active:true,currentWindow:true}); await chrome.sidePanel.open({windowId:tab.windowId}); })()', awaitPromise: true, userGesture: true });
      assert(!result.exceptionDetails, 'Browser-owned side panel opens in isolated compatibility fixture');
    },
    async captureDiagnostic() {
      const { result, exceptionDetails } = await command('Runtime.evaluate', {
        expression: `(async () => { const r = await chrome.runtime.sendMessage({channel:'palladin.secret-capture.v1',type:'get'}); return {status:r?.status, phase:document.querySelector('main')?.dataset.phase, review:!!document.querySelector('.capture-review'), formStatus:document.querySelector('.entry-form-status')?.textContent, invalidFields:[...document.querySelectorAll('.capture-review input:invalid')].map(input=>({autocomplete:input.autocomplete,required:input.validity.valueMissing,pattern:input.validity.patternMismatch,type:input.validity.typeMismatch}))}; })()`,
        awaitPromise: true, returnByValue: true,
      });
      return exceptionDetails ? {error:true} : result.value;
    },
    async hasCaptureReview() { return evaluate('Boolean(document.querySelector(".capture-review"))') },
    async captureIdentityName() { return evaluate('document.querySelector(".capture-review-identity strong")?.textContent ?? ""') },
    async captureVaultIs(name) { return evaluate(`document.querySelector('.capture-review [role="combobox"][aria-label="Destination Vault"]')?.textContent === ${JSON.stringify(name)}`) },
    async captureCustomOptionNames() {
      return evaluate(`(() => {const options=[...document.querySelectorAll('.capture-custom-fields [role="option"]')];return {nativeSelect:!!document.querySelector('.capture-custom-fields select'),options:options.map(option=>option.textContent.trim()),geometry:options.map(option=>{const rect=option.getBoundingClientRect(),hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);return {x:rect.x,y:rect.y,width:rect.width,height:rect.height,viewportWidth:innerWidth,viewportHeight:innerHeight,hitClass:hit?.className,hitTag:hit?.tagName};}),allReachable:options.every(option=>{const rect=option.getBoundingClientRect(),hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);return rect.top>=0&&rect.bottom<=innerHeight&&!!hit&&(hit===option||option.contains(hit));})};})()`);
    },
    async captureFieldReachable(selector) {
      await wait(() => evaluate('document.getAnimations().every(animation => animation.effect?.getComputedTiming().iterations === Infinity || animation.playState !== "running")'), 'capture transition settled');
      const {root}=await command('DOM.getDocument');
      const fullSelector='.capture-review '+selector;
      const {nodeId}=await command('DOM.querySelector',{nodeId:root.nodeId,selector:fullSelector});
      assert(nodeId, 'Expected capture field exists');
      await command('DOM.scrollIntoViewIfNeeded',{nodeId});
      return evaluate(`(() => {const field=document.querySelector(${JSON.stringify(fullSelector)}),rect=field.getBoundingClientRect();const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);return {visible:rect.width>0&&rect.height>0&&rect.top>=0&&rect.bottom<=innerHeight+1,reachable:hit===field};})()`);
    },
    async captureFooterLayout(name) {
      const node = (await command('Accessibility.getFullAXTree')).nodes.find(node => !node.ignored && node.role?.value === 'button' && node.name?.value === name);
      assert(node, 'Capture save action exists');
      await command('DOM.scrollIntoViewIfNeeded', {backendNodeId:node.backendDOMNodeId});
      await wait(() => evaluate('document.getAnimations().every(animation => animation.effect?.getComputedTiming().iterations === Infinity || animation.playState !== "running")'), 'capture transition settled');
      return evaluate(`(() => {
        const button=[...document.querySelectorAll('.capture-review button')].find(button=>button.textContent.trim()===${JSON.stringify(name)});
        const rect=button.getBoundingClientRect(), panel=document.querySelector('.capture-review').getBoundingClientRect();
        const hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
        return {theme:document.documentElement.dataset.theme,width:innerWidth,height:innerHeight,horizontalOverflow:document.documentElement.scrollWidth>innerWidth+1,panelFits:panel.left>=-1&&panel.right<=innerWidth+1,footerVisible:rect.top>=0&&rect.bottom<=innerHeight+1,footerReachable:hit===button||button.contains(hit)};
      })()`);
    },
    async grantScrollLayout() {
      return evaluate(`(() => {
        const list = document.querySelector('.grant-list');
        const panel = document.querySelector('.grants-panel');
        const content = document.querySelector('.vault-content');
        const heading = document.querySelector('.grant-list-controls');
        const top = heading.getBoundingClientRect().top;
        list.scrollTop = 200;
        return { listScrolls: list.scrollTop > 0, panelFits: panel.scrollHeight <= panel.clientHeight + 1, contentFits: content.scrollHeight <= content.clientHeight + 1, headingStable: top === heading.getBoundingClientRect().top };
      })()`);
    },
    async trustedMouseMove() {
      // Observe a browser-generated input event without invoking the product's
      // activity command or touching its session store/clock.
      await evaluate(`(() => {
        const state = { observed: false, trusted: false };
        globalThis.__palladinTestMovement = state;
        window.addEventListener('mousemove', event => {
          state.observed = true; state.trusted = event.isTrusted;
        }, { once: true });
      })()`)
      await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8 + (++movement % 2), y: 8 })
      await wait(() => evaluate('globalThis.__palladinTestMovement?.observed === true'), 'native mouse movement')
      const trusted = await evaluate('globalThis.__palladinTestMovement?.trusted === true')
      await evaluate('delete globalThis.__palladinTestMovement')
      if (!trusted) throw new Error('Untrusted native popup mouse movement')
    },
    async inspectTargets() {
      const targets = (await send('Target.getTargets')).targetInfos
      return {
        attachedPopupPresent: targets.some(info => info.targetId === target.targetId),
        popupPresent: targets.some(info => info.url === popupUrl),
        ownWorkerPresent: targets.some(info => info.type === 'service_worker' && info.url.startsWith(`chrome-extension://${extensionId}/`)),
      }
    },
    async click(name, role = 'button', { completedText } = {}) {
      let attempts = 0
      await wait(async () => {
        const completed = () => completedText ? evaluate(`document.body.innerText.includes(${JSON.stringify(completedText)})`) : false;
        if (attempts > 0 && await completed()) return true;
        const node = (await command('Accessibility.getFullAXTree')).nodes.find((node) =>
          !node.ignored && node.role?.value === role && (name instanceof RegExp ? name.test(node.name?.value ?? '') : node.name?.value === name))
        if (!node) return false
        attempts += 1
        try { return await clickButton(node.backendDOMNodeId) || await completed(); }
        catch (error) { if (await completed()) return true; throw error; }
      }, `trusted button click: ${name}`)
      return { attempts }
    },
    async clickOpeningBrowserDialog(name) {
      const node = (await command('Accessibility.getFullAXTree')).nodes.find(node =>
        !node.ignored && node.role?.value === 'button' && node.name?.value === name)
      assert(node?.backendDOMNodeId, 'Native dialog trigger must be visible')
      await wait(() => clickNode(node.backendDOMNodeId), 'native dialog trigger click')
    },
    async fill(selector, value, { replace = false } = {}) {
      await wait(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), selector)
      const { root } = await command('DOM.getDocument')
      const { nodeId } = await command('DOM.querySelector', { nodeId: root.nodeId, selector })
      const { node } = await command('DOM.describeNode', { nodeId })
      await wait(async () => {
        if (await evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`)) return true;
        await clickNode(node.backendNodeId);
        return evaluate(`document.activeElement === document.querySelector(${JSON.stringify(selector)})`);
      }, 'input receives trusted focus');
      if (replace) {
        await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA',
          modifiers: process.platform === 'darwin' ? 4 : 2, commands: ['selectAll'] })
        await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA' })
      }
      await command('Input.insertText', { text: value })
    },
    async configureConnection(connection) {
      const { result, exceptionDetails } = await command('Runtime.evaluate', {
        expression: `(async () => { const r = await chrome.runtime.sendMessage(${JSON.stringify({ type: 'config/connections/save', connection })}); return { ok: r?.ok, code: r?.code } })()`,
        awaitPromise: true, returnByValue: true,
      });
      return exceptionDetails ? { error: true } : result.value;
    },
    async unmuteCaptureSite(site) {
      const { result, exceptionDetails } = await command('Runtime.evaluate', {
        expression: `(async () => { const r = await chrome.runtime.sendMessage(${JSON.stringify({ type: 'capture-settings/unmute', site })}); return r?.ok === true && !r.mutedSites.includes(${JSON.stringify(site)}); })()`,
        awaitPromise: true, returnByValue: true,
      });
      return !exceptionDetails && result.value === true;
    },
    async connectionFormState() {
      return evaluate(`(() => {
        const form = document.querySelector('.server-settings-form');
        if (!form) return null;
        const checks = form.querySelectorAll('input[type="checkbox"]');
        return { sharedUnlock: checks[0]?.checked, allowHttp: checks[1]?.checked,
          saveDisabled: form.querySelector('button[type="submit"]')?.disabled };
      })()`)
    },
    async optionValue(selector, index) {
      return evaluate(`document.querySelector(${JSON.stringify(selector)})?.options[${Number(index)}]?.value`)
    },
    // Test-only HTML selection for non-security presentation preferences.
    async select(selector, value) {
      await wait(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), selector)
      await evaluate(`(() => {
        const select = document.querySelector(${JSON.stringify(selector)});
        select.value = ${JSON.stringify(value)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      await wait(() => evaluate(`document.querySelector(${JSON.stringify(selector)}).value === ${JSON.stringify(value)}`), 'selected option applied')
    },
    async brandTypography() {
      await wait(() => evaluate('document.fonts.status === "loaded"'), 'bundled brand font loaded');
      return evaluate(`(() => { const style = getComputedStyle(document.querySelector('.wordmark')); return { family: style.fontFamily, weight: style.fontWeight, size: style.fontSize, spacing: style.letterSpacing, loaded: document.fonts.check('800 30px Inter') }; })()`);
    },
    async observeResize() {
      await evaluate(`(() => {
        globalThis.__popupSizes = [];
        let frames = 0;
        const sample = () => { const panel = document.querySelector('.auth-form-panel'); const popup = document.querySelector('.popup'); globalThis.__popupSizes.push({ width: innerWidth, height: innerHeight, popupScroll: popup ? popup.scrollHeight-popup.clientHeight : 0, popupOverflow: popup ? getComputedStyle(popup).overflowY : '', scroll: panel ? panel.scrollHeight - panel.clientHeight : 0, overflow: panel ? getComputedStyle(panel).overflowY : '' }); if (++frames < 60) requestAnimationFrame(sample); };
        requestAnimationFrame(sample);
      })()`);
    },
    async keptViewportSize(size) {
      await wait(() => evaluate('globalThis.__popupSizes?.length >= 60'), 'popup resize sampling complete');
      return evaluate(`globalThis.__popupSizes.every(size => size.width === ${Number(size.width)} && size.height === ${Number(size.height)})`);
    },
    async resizeSamples() { await wait(() => evaluate('globalThis.__popupSizes?.length >= 60'), 'popup resize samples'); return evaluate('globalThis.__popupSizes'); },
    async waitWidth(min, max) { await wait(async () => { const size = await this.viewportSize(); return size.width >= min && size.width <= max }, 'popup resize settled') },
    async waitHeight(min, max) { await wait(async () => { const size = await this.viewportSize(); return size.height >= min && size.height <= max }, 'popup height settled') },
    async viewportSize() { return evaluate('({ width: innerWidth, height: innerHeight })') },
    // Compare synthetic test material inside the native context; diagnostics stay value-free.
    async secretCaptureFieldsMatch(expected) {
      return evaluate(`Object.entries(${JSON.stringify(expected)}).every(([selector, value]) => document.querySelector('.capture-review ' + selector)?.value === value)`)
    },
    async watchText(text) {
      await evaluate(`(() => {
        globalThis.__palladinTestTextObserver?.disconnect();
        globalThis.__palladinTestTextSeen = document.body.innerText.includes(${JSON.stringify(text)});
        globalThis.__palladinTestTextObserver = new MutationObserver(() => {
          globalThis.__palladinTestTextSeen ||= document.body.innerText.includes(${JSON.stringify(text)});
        });
        globalThis.__palladinTestTextObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
      })()`)
    },
    async sawWatchedText() { return evaluate('globalThis.__palladinTestTextSeen === true') },
    async webStorageExcludes(values) {
      return evaluate(`(() => {
        const stored = JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]);
        return ${JSON.stringify(values)}.every(value => !stored.includes(value));
      })()`)
    },
    async inputValue(selector) { return evaluate(`document.querySelector(${JSON.stringify(selector)})?.value`) },
    async hasText(text) { return evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`) },
    // Exercise the same private command as CopyButton, inside the real native
    // popup sender boundary. Only a boolean leaves the browser; no clipboard,
    // synthetic secret, key, or command response enters reports.
    async revealedFieldMatches(vaultId, entryId, field, expected) {
      const { result, exceptionDetails } = await command('Runtime.evaluate', {
        expression: `(async () => { const r = await chrome.runtime.sendMessage(${JSON.stringify({ type: 'vault/reveal', vaultId, entryId, field })}); return r?.ok === true && r.reveal?.value === ${JSON.stringify(expected)} })()`,
        awaitPromise: true, returnByValue: true,
      })
      return !exceptionDetails && result.value === true
    },
    async revealDeniedWhileLocked(vaultId, entryId) {
      const { result, exceptionDetails } = await command('Runtime.evaluate', {
        expression: `(async () => { const r = await chrome.runtime.sendMessage(${JSON.stringify({ type: 'vault/reveal', vaultId, entryId, field: 'password' })}); return r?.ok === false && r.code === 'locked' && !('reveal' in r) })()`,
        awaitPromise: true, returnByValue: true,
      })
      return !exceptionDetails && result.value === true
    },
    async revealDeniedForOtherAccount(vaultId, entryId) {
      const { result, exceptionDetails } = await command('Runtime.evaluate', {
        expression: `(async () => { const r = await chrome.runtime.sendMessage(${JSON.stringify({ type: 'vault/reveal', vaultId, entryId, field: 'password' })}); return r?.ok === false && r.code === 'decrypt-failed' && !('reveal' in r) })()`,
        awaitPromise: true, returnByValue: true,
      })
      return !exceptionDetails && result.value === true
    },
    async hasNativeSidePanelApi() { return evaluate('typeof chrome.sidePanel?.open === \'function\'') },
    async hasButton(name) { return (await command('Accessibility.getFullAXTree')).nodes.some((node) =>
      !node.ignored && node.role?.value === 'button' && (name instanceof RegExp ? name.test(node.name?.value ?? '') : node.name?.value === name)) },
    async buttonDisabled(name) {
      const node = (await command('Accessibility.getFullAXTree')).nodes.find(node =>
        !node.ignored && node.role?.value === 'button' && node.name?.value === name);
      assert(node, 'Expected button exists');
      return node.properties?.some(property => property.name === 'disabled' && property.value.value === true) ?? false;
    },
    async waitButton(name) { await wait(() => this.hasButton(name), name) },
    async checkboxChecked(name) {
      const node = (await command('Accessibility.getFullAXTree')).nodes.find(node => !node.ignored && node.role?.value === 'checkbox' && node.name?.value === name);
      return node?.properties?.find(property => property.name === 'checked')?.value.value === 'true';
    },
    async waitSwitch(name, checked) {
      await wait(async () => (await command('Accessibility.getFullAXTree')).nodes.some(node =>
        !node.ignored && node.role?.value === 'switch' && node.name?.value === name
        && node.properties?.some(property => property.name === 'checked' && String(property.value.value) === String(checked))),
      `switch ${name}: ${checked}`)
    },
    async waitText(text, timeoutMs) { await wait(() => evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`), text, timeoutMs) },
    async screenshot(file) { await wait(() => evaluate('document.getAnimations().every(animation => animation.effect?.getComputedTiming().iterations === Infinity || animation.playState !== "running")'), 'finite UI transitions settled'); const { data } = await command('Page.captureScreenshot'); await writeFile(file, Buffer.from(data, 'base64')) },
    async dismiss() {
      await send('Target.closeTarget', { targetId: target.targetId });
      await wait(async () => !(await send('Target.getTargets')).targetInfos.some(info => info.targetId === target.targetId), 'native surface closed');
      socket.close();
    },
    close() { socket.close() },
  }
}
