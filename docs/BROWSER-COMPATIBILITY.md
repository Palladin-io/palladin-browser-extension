# Browser compatibility

Palladin has one security-critical extension core and three small manifest
targets. These targets are development packaging contracts, not production
support or browser-store certification. Do not use these builds with production
credentials.

## Build targets

| Target | Development floor | Artifact | Current status |
|--------|-------------------|----------|----------------|
| Chromium | Chrome 120-compatible MV3 | `dist/chromium/` | Development baseline for Chrome, Chromium, Brave, Edge, and Opera |
| Firefox | Firefox desktop 140 | `dist/firefox/` | Shared-unlock tests and synthetic installed login capture/review/save pass on 140/155 on macOS arm64; full platform/distribution acceptance is pending |
| Safari | Safari 16.4 | `dist/safari/` | Development resources; modal fallback tested in Chromium simulation; native 16.4 unverified and further Safari acceptance cancelled for this task |

Chrome, Chromium, Brave, Edge, and Opera intentionally share one artifact. Do
not add an Opera fork or a second Chromium overlay. A store may wrap or sign the
artifact differently, but it must not change the runtime bundle or permissions.

Inline Unlock/Sign in requests the native toolbar popup. Chrome 120–126 restricts
`action.openPopup()` to policy-installed extensions; when the API is absent or
refuses the request, the inline surface directs the user to open Palladin from
the browser’s Extensions menu. It does not open a side panel.

## Capture review surfaces and current evidence

Unlocked capture Review expands the same notification into a capture-only
extension-origin iframe for explicit edit/save. A private capability handoff,
browser-authenticated Ports and repeated source/candidate/session checks authorize
only that capture. The Entry thumbnail explicitly opens its pending draft in the
native popup before save or the saved Entry detail afterward. Unlock and manual
Entry-detail TOTP scanning retain their native surfaces.

Chromium and browsers with Popover support use a nonmodal top-layer surface.
The Safari 16.4 fallback uses a modal dialog at the same position with a transparent
backdrop: the browser blocks interaction elsewhere while review is open.
Escape clears the frame and its worker ownership. An actual Chromium test with
Popover support removed verifies real modal behavior, trusted controls, resize,
reduced motion, background inertness and foreign-dialog interference. Native
Safari 16.4 rendering is unverified. The user cancelled further Safari work and
acceptance; that unverified platform is not a blocker for this task.

Top-layer containment, strict ancestry/style checks and interference rejection
mitigate hostile overlays. They do not guarantee browser-authenticated visibility
at the exact click. The explicit capture-only residual-risk exception in
`AGENTS.md` does not permit general Vault, unlock, approval or reveal APIs inside
the embedded surface.

The Chromium inline matrix covers login, card, key and federated review/save and
explicit draft/saved thumbnail destinations; separate TOTP and generator runs
cover their inline flows. Native-editor suites remain distinct coverage and open
the toolbar popup explicitly. Actual Firefox 140 and 155 passed synthetic
installed login capture, inline review and encrypted save. These results do not
establish every capture type, real-provider behavior, store review or release
acceptance on those browsers.

Build all artifacts with:

```bash
npm run build
```

Build or run one target with:

```bash
npm run build:chromium
npm run build:firefox
npm run build:safari

npm run dev:chromium
npm run dev:firefox
npm run dev:safari
```

The scripts validate the target before starting Vite. Each manifest is the deep
merge of `manifest/manifest.base.json` and exactly one target overlay. Arrays are
replaced, not appended, so permission differences remain explicit and auditable.

All targets package production, staging, and `localhost:5000` as known API
origins. Settings saves an exact API/panel pair and requests optional host access
for a custom API (also the panel on Firefox/Safari). HTTP, including localhost,
requires explicit consent for the pair; editing either address resets that
consent. Switching the API or panel signs out and clears the local encrypted
cache. Shared-unlock OFF alone preserves completed independent sessions.
See [connection configuration](SHARED-UNLOCK-CONNECTIONS.md) for trust boundaries
and the current runtime acceptance evidence.

## Manifest differences

### Chromium family

- `manifest.chromium.json` owns the public key that derives the unpacked
  development ID `hmljnknogdeonphikmeofcbkikmpokba`. The Chrome Web Store
  assigns the store ID `ecejlpkceehnckgenjafoppffmbmmagf`. The native-host
  allowlist contains exactly the store origin
  `chrome-extension://ecejlpkceehnckgenjafoppffmbmmagf/` and the development
  origin `chrome-extension://hmljnknogdeonphikmeofcbkikmpokba/` in both debug and
  release CLI builds; changing either
  ID is therefore a cross-component protocol and packaging change.
- Packaged and debug Chromium builds connect to the same `io.palladin` host.
  The store extension may use a development CLI. `palladin browser install`
  selects the local executable; the host name does not attest its build or
  secure-storage mode. Chrome parent verification and the exact browser-authored
  Extension ID remain required. Reinstall the updated CLI host and rebuild older
  debug extension artifacts that still request `io.palladin.debug`.
- The artifact requests `offscreen` because Chromium's service worker delegates
  timed clipboard clearing to a short-lived offscreen document.
- The shared `scripting` permission is used only with `activeTab`, after explicit
  popup unlock, to install the fixed value-free liveness bootstrap into an
  already-open top frame. It cannot widen host access and never injects secrets.
- Chromium and Firefox include `identity` to open the sign-in window of an MCP server's
  provider. The redirect address contains the extension ID, so each store item has its
  own, and the metadata document of a deployment must list all of them. Safari shows
  "web panel or CLI" instead.
- Chromium includes `webNavigation` for on-demand browser-authored Agent frame
  and document checks. It does not subscribe to browsing-history events.
  Shared unlock also uses it to verify the current top-level document.
  External connection patterns permit dynamic self-hosted routing without a
  rebuild; they do not authorize a panel. The worker admits only the exact
  active API/panel pair saved in extension-owned Settings, with browser-provided
  sender and document checks. Full platform acceptance remains pending;
  historical Identity/Entry/lifecycle results for Chrome, Chromium, Brave and
  Edge are recorded separately. See
  [shared-unlock evidence](SHARED-UNLOCK-PLATFORM-EVIDENCE.md#actual-chromium-product-channel---2026-09-11).
- The artifact does not request `management` or inspect installed extensions.
  First-run password-manager guidance opens Chrome-owned settings only after an
  explicit click.
- Chrome, Chromium, Brave, Edge, and Opera consume this same artifact. The
  current Agent Inject Native Host is deliberately narrower: Google Chrome on
  macOS, and Google Chrome or Chromium on Linux when the CLI uses Convenience key
  protection (including a custom `--user-data-dir` registered with
  `palladin browser install --chrome-user-data-dir <dir>`). Linux Hardened,
  Windows and all other browsers fail closed.

### Firefox

- `manifest.firefox.json` sets the stable Gecko ID
  `browser-extension@palladin.io` and a Firefox 140 floor.
- It declares a `background.scripts` fallback alongside the shared MV3 service
  worker entry. Firefox uses the background script because it does not run
  `background.service_worker`; current Chromium uses the service worker.
- Firefox's installation-time data declaration lists `authenticationInfo` and
  `browsingActivity`. Palladin transmits encrypted account and credential data and
  login page addresses (`docs/TELEMETRY.md`) to Palladin services. Agent Inject is not enabled for Firefox yet.
- Firefox does not request `management` or inspect installed add-ons. Its
  first-run guidance links to Firefox-owned password and add-on settings.
- The target does not request `offscreen`, which Firefox does not implement.
- Firefox 140–152 lacks capture's browser-issued `sender.documentId`. Its explicit
  compatibility path binds commands to a live browser-authenticated content Port,
  browser tab/frame/origin and a worker-issued route identity; disconnect and
  navigation revoke that route. The embedded frame has its own authenticated Port
  and private ownership challenge. Page-supplied IDs cannot authorize a route.
  Newer Firefox uses its browser-document identity rather than this legacy path.

### Safari

- `manifest.safari.json` sets a Safari 16.4 floor because the extension uses the
  session-storage API for ephemeral security state, which Safari supports from
  16.4. The password-sealed account envelope itself uses `storage.local`.
- The build output is web-extension source, not a distributable Safari app.
  Production packaging must convert it into an Xcode Safari Web Extension and
  ship a containing app.
- Safari native messaging talks to the containing app extension and ignores the
  Chrome-style native host name. The current Agent Inject Native Messaging host
  is therefore not Safari-compatible without a dedicated containing-app adapter.
- The target does not request `offscreen`, which Safari does not implement.
- First-run coexistence guidance opens Apple/browser extension help and never
  claims installed-extension detection.

## Known runtime gaps

- Panel availability is checked against the browser's actual native opening API,
  not the build target alone. Opera135.0.5973.133/Chromium151.0.7922.176 with the
  current Chromium artifact exposes neither `chrome.sidePanel.open` nor
  `chrome.sidebarAction.open` in the native observation. Its popup offers the
  ordinary Web-panel action instead of a dead side-panel button. This is not
  an Opera native-sidebar adapter or native-panel acceptance. Chrome152,
  Edge153 and Brave1.95.101 passed the actual native-panel scenario separately.

- Firefox and Safari do not yet have a replacement for Chromium's offscreen
  clipboard-clear path. Copy controls are therefore not rendered on those
  targets, and the worker rejects copy reveal/arm commands before decryption.
- Firefox Native Messaging requires a separately installed host manifest whose
  `allowed_extensions` includes the Gecko ID. That installer and end-to-end
  validation are pending; Firefox Agent Inject therefore fails closed today.
- Safari Agent Inject requires a containing-app/native-extension adapter. It is
  not enabled by producing `dist/safari/` alone.
- Automated checks cover generated manifests, TypeScript, bundles and the scoped
  installed/synthetic browser flows described above. They do not replace full
  platform or store-review testing.
- Chromium Native Messaging supplies the extension ID but not reliable store
  provenance. The owner-approved Chrome/macOS boundary is Google-signed Chrome
  plus the exact compiled extension origin. A locally installed or replaced
  unpacked extension with the same public key and ID can receive approved Inject
  values and remove its own page checks; that local replacement is outside this
  boundary. Independent store-artifact attestation is possible future hardening,
  not a current gate. Release still requires an updated signed runtime and
  acceptance of the exact installed builds; a generated ZIP does not prove either.
- The current Runtime allowlists exactly the store and development origins in
  every build and attests Google Chrome on macOS. On Linux it serves
  Google Chrome and Chromium only with Convenience key protection; that boundary
  is documented in the Agent repository.
  Firefox must use its stable Gecko ID through `allowed_extensions`; Safari must
  use the signed containing-app/native-extension binding. Neither future adapter
  may trust an extension ID supplied in a message payload.

These gaps are why the Firefox and Safari rows describe a build foundation, not
feature parity or production support.

## Platform references

- [Cross-browser MV3 background scripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)
- [Firefox browser-specific settings and extension IDs](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings)
- [Firefox built-in data collection consent](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)
- [Safari web-extension compatibility](https://developer.apple.com/documentation/safariservices/assessing-your-safari-web-extension-s-browser-compatibility)
- [Safari native messaging](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension)
