# Palladin - Browser Extension

Manifest V3 browser extension for Palladin, a zero-knowledge password manager for
people and their AI agents. Two jobs: classic **user autofill** (unlock, fill,
capture, generate) and **secure agent fill**, where a browser-using agent logs in
through the extension while the secret bypasses the LLM context. All
encryption/decryption happens on-device - the server never sees plaintext.

## Security First

**This is a password manager. Users trust us with their most sensitive
credentials. Security is a hard constraint, never a trade-off.** PR reviewers must
treat any violation below as a Critical (blocking) finding.

- **Keys live only in the active service-worker JS memory.** Never write MK,
  private keys, VK, VDK, EntryDEK, or derived keys to `chrome.storage.session`,
  `localStorage`, `sessionStorage`, `IndexedDB`, `chrome.storage.local`, or
  `chrome.storage.sync`. A service-worker restart fails closed to locked and
  requires a fresh client-side unlock. Auto-lock and wipe keys on lock/logout.
  The only exception is the Identity v2 Secret Key in the `identity-kdf/v3`
  browser device wrapper (non-extractable WebCrypto key, IndexedDB). Sign-out
  keeps it, so signing in again needs only the password; only the explicit
  Settings "Remove account from this browser" action deletes it. It must never
  be extended to MK or any other key.
- **No inline crypto.** All encryption/decryption comes from the shared crypto
  package (bundled locally - MV3 forbids remote code). Never hand-roll crypto in
  a background handler, content script, or popup component.
- **Local cache holds ciphertext only.** Never persist a decrypted secret, key,
  or plaintext field to disk in any form.
- **Never leak secrets to logs.** Passwords, keys, tokens, and mnemonics must
  never reach `console.log`, `debugPrint`, analytics, or diagnostics. Failure
  telemetry is value-free (shape only, never values).
- **Confirmation UI uses an explicit extension-owned boundary.** General approvals,
  unlock and secret reveal remain in the native popup or an input-free closed
  shadow-root surface. The product-owner-approved capture flow is the narrow
  exception: review and save/update stay in a capture-only extension-origin
  iframe inside the notification. The same frame and gates carry the
  owner-approved save of a received shared Entry (`docs/SHARED-ENTRY-SAVE.md`). It must use private capability handoff,
  browser-authenticated Ports, source/candidate/session binding and worker-side
  authorization immediately before mutation. Top-layer containment, strict
  ancestry/style checks and interference rejection mitigate page overlays;
  they do not guarantee browser-authenticated visibility at the exact click.
  This residual capture-only risk is explicit; it does not authorize general
  Vault APIs, unlock, approval or reveal in the embedded frame. See
  `docs/plans/2026-11-06-capture-prototype-parity.md`.
- **Strict eTLD+1 origin gate before every fill.** The frame's eTLD+1 (Public
  Suffix List) must equal the entry's registered domain; HTTPS-only; re-checked
  after navigation. Automatic and exact-match fill never crosses stored hosts.
  A sibling host may be shown only as a related-site candidate and filled only
  after a closed-surface, per-entry choice; that choice may continue only through
  later login and TOTP stages in the same tab and exact live host. The final DOM
  write is rebound to the exact live host. An entry with no domain is fail-closed.
- **Automatic exact-host first-match autofill is intentional user UX.** While
  unlocked, passive detection of an empty standard login form may perform one
  fill-only operation (`submit: false`) without focus or a click. The canonical
  order is the exact-host Credential the user used last in any of their browsers
  (stored locally and on the server only as one client-encrypted document), then the
  deterministic name-sorted first exact match. During a federated sign-in flow, a provider account the user explicitly
  chose from a remembered sign-in method ranks first on that provider's own page
  (`docs/FEDERATED-SIGNIN.md`). One explicit one-click
  sign-in may submit its own bounded stages (`docs/AUTOFILL-POLICY.md`). The page never chooses the Entry or widens the
  host. Related/sibling
  hosts (beyond that same-tab stage continuation), form submission, cards, and
  neutral custom fields always require an explicit extension-owned action. Do not add a blanket user-intent requirement
  to automatic exact-host fill without an explicit product decision. Full
  rationale and invariants: `docs/AUTOFILL-POLICY.md`. A separate bounded TOTP
  stage may fill at the same URL under that policy. User autofill does not use
  grants. Agent grants are enforced by the Rust runtime before it sends prepared
  values over Native Messaging; the extension never evaluates grant policy.
- **Security over convenience.** If a shortcut weakens the model, it is not
  acceptable regardless of deadline pressure.

## Mandatory UI workflow: mockup first, pixel-perfect implementation

For every new or changed user-facing screen, component or interaction, update the
interactive mockup **before integrating the feature into the application**. This
includes small UI changes; backend-only changes with no visible effect do not
require a mockup. Do not restart the design from scratch for each feature.

1. **Recover the current baseline.** Read the Palladin root's
   `.agents/skills/palladin-design/SKILL.md`, `design/workbench/README.md`,
   `design/workbench/COMPONENTS.md` and `design/workbench/sources.json`,
   then the product catalog and concern-specific documents listed there.
   Compare pinned sources with the affected repository's latest `main`; refresh
   stale sources/dependencies before designing, preserving accepted in-progress
   mockups. Never edit generated `.sources/` files. In a standalone checkout,
   locate the root/workbench through existing worktrees; if unavailable, ask for
   its location instead of inventing a replacement.
2. **Update the interactive mockup first.** Reuse actual product React components,
   layouts, CSS tokens and local assets. Mock only data, API/crypto and browser
   side effects with fictional, memory-only fixtures. Make the affected flow
   clickable, including navigation, submit/cancel and relevant loading, empty,
   error and disabled states. Do not connect previews to staging or production.
3. **Reuse the accepted style.** Use existing buttons, tabs, selection treatments,
   chips, zones, inputs, icons, spacing and grain. Do not copy shell JSX, create
   parallel look-alike controls, invent colors or use generic `frontend-design`,
   retired HTML/Astro prototypes or old design skills as a new visual baseline.
   If a required component/pattern is missing or its design is unclear, **ask the
   owner with a concrete proposal before inventing it**. Once agreed, implement
   one reusable component for both preview and product, not two copies.
4. **Agree the concrete result.** Show a runnable preview/link and record the
   accepted revision and states in the existing task plan. Obtain acceptance of
   new visual/interaction decisions before product integration. Existing explicit
   acceptance of that exact mockup remains valid; do not ask again or reopen it.
5. **Implement pixel for pixel.** The accepted mockup is the binding visual and
   interaction specification. Preserve component composition, geometry, typography,
   icons, colors, borders, spacing, grain and responsive behavior while replacing
   fixture boundaries with production logic. Any intended deviation requires
   updating the mockup and agreement first. Never weaken security to match a demo.
6. **Verify before handoff.** Compare mockup and implementation screenshots at the
   same viewport, theme, locale and equivalent synthetic data/state; fix visual
   differences, and exercise the actual flow. Check light/dark, long labels and
   scrolling, web at 1520px and narrow widths, or extension popup and side-panel
   sizes as applicable. Passing build/unit tests alone is not pixel-perfect
   evidence. Include the mockup revision/link and visual/interaction results in
   the PR; retain the fixture flow as the baseline for subsequent work.

On-page surface map: `design/workbench/notifications.html` in the Palladin root
renders every surface this extension shows on web pages (capture notices, capture
review frames, saved confirmations, short page notes, inline autofill suggestions,
the inline generator and the one-click sign-in toast) from the pinned product
sources with fictional fixtures, switchable between light/dark and PL/EN. When you
add or change such a surface, add or update its entry in
`design/workbench/src/oauth-review/notifications.tsx` in the matching root change
and check it there in both themes. The popup itself is covered by
`design/workbench/extension.html`, not by this map.

New Entry type: follow `docs/ADDING-ENTRY-TYPE.md`. Every type a member can add by
hand must appear in the type list beside the Add entry form.

Extension references: start with `docs/COMPONENT-CATALOG.md`, then
`docs/POPUP-DESIGN.md` and the selected component source/current consumer.
Style sources are `src/popup/popup.css`, `src/popup/redesign.css` and
`src/popup/viewport.css`; preserve the original App/UnlockedScreen layouts.
A browser-tab mockup does not verify native popup resizing or worker security.

## Architecture

Three cooperating layers plus a typed message bridge that is the foundation for
passkeys and agent fill. Build it correctly - everything else in this scaffold is
a stub that plugs into it.

```
page main world  <-- window.postMessage -->  isolated world  <-- chrome Port -->  service worker
   (untrusted)         (validated bridge)      (enforcement)         (routing)        (gatekeeper)
```

- **Service worker** (`src/background/`) - bootstrap, Port routing, session
  state. Later: sync engine, push registration, and authenticated native-runtime
  dispatch. It is the
  trust boundary: it never performs a security-sensitive action on the strength
  of a page-originated message alone.
- **Popup** (`src/popup/`) - thin React surface (unlock, list, search, generator,
  settings, grants, encrypted sharing and audit). Entries are edited in the
  add-entry form; workspace operations use the worker-owned typed command channel.
- **Isolated-world content script** (`src/content/isolated/`) - runs in the
  extension's isolated world; the enforcement point. Validates every main-world
  message (source + origin + nonce + direction + payload type) before relaying it
  to the worker, and relays worker replies back. Field detection and inline menu
  live here. Zero crypto: it only ever receives a ready-to-use value after the
  worker has cleared every gate.
- **Main-world content script** (`src/content/main/`) - runs in the PAGE's JS
  context, so it is treated as untrusted. It intercepts `navigator.credentials`
  WebAuthn calls in top-level HTTPS documents and cannot reach `chrome.*` or
  secrets; see `docs/AUTOFILL-POLICY.md` for the passkey gates.

### The message bridge (`src/shared/messaging/`)

- **One typed vocabulary, two transports.** Messages are a discriminated union
  (`BridgeMessage`) validated by exhaustive type guards. Between main and isolated
  worlds they travel in a `WindowEnvelope` (channel tag + direction + per-page
  session nonce); between the isolated world and the worker they travel bare over
  a `chrome.runtime.Port` (already page-isolated).
- **The main world shares its JS context with the page.** The envelope fields
  (origin, source, nonce, direction) are defense-in-depth, NOT a trust anchor - a
  hostile page script can observe the nonce. Real trust lives in the worker's
  gates. Say this plainly; do not overstate what the nonce buys.
- **Never widen a payload to `unknown`.** Extend the union so every transport
  stays exhaustively type-checked. A new message type without a guard branch must
  fail the compile.

### Passkeys-ready from day one

The fill path is designed as a registry of `FulfillmentStrategy` objects
(`matches(context)` / `execute(entry, context)`): credentials fill DOM fields
today; passkeys answer an intercepted WebAuthn call through the same bridge. Do
not special-case one credential type in a way that blocks the others.

## Project Structure

```
manifest/          # Manifest source of truth (auditable JSON, merged by build-manifest.ts)
  manifest.base.json       # shared MV3 base
  manifest.chromium.json   # Chrome / Chromium / Brave / Edge / Opera overlay
  manifest.firefox.json    # Firefox-specific compatibility and signing metadata
  manifest.safari.json     # Safari-specific compatibility metadata
  build-manifest.ts        # small pure deep-merge; the ONLY manifest generator
icons/             # reviewed Palladin brand source + 16/32/48/128 PNG derivatives
scripts/           # build/dev helpers (no deps)
src/
  background/      # service worker: bootstrap, router (pure), session stub
  popup/           # React 19 popup
  content/
    isolated/      # isolated-world content script (bridge enforcement)
    main/          # main-world content script (WebAuthn interceptor)
  shared/
    messaging/     # typed bridge protocol, validation, Port names
```

## Build & Targets

| Layer | Choice | Notes |
|-------|--------|-------|
| Bundler | Vite + `@crxjs/vite-plugin` | MV3-native: handles worlds, SW module bundling, HMR |
| UI | React 19 + TypeScript (strict) | popup and capture-only extension frame |
| Manifest | MV3 target overlays | One Chromium-family artifact plus Firefox and Safari adapters |
| Tests | Vitest | node environment; pure units |

- **One build serves all Chromium browsers.** Chrome, Chromium, Brave, Edge, and
  Opera share the `chromium` target. Firefox and Safari use small overlays in
  `manifest/`, selected by `PALLADIN_TARGET` and merged by `build-manifest.ts`.
  Do not fork the base manifest or add an Opera target.
- **The manifest source of truth is `manifest/*.json`,** never the generated
  `dist/manifest.json`. Least-privilege review reads our source.
- Verify: `npm ci && npm run build` produces target artifacts under `dist/`;
  `npm test` is green. See `docs/BROWSER-COMPATIBILITY.md` before claiming
  runtime or store support for a target.

## Manifest & Permissions

- **Least privilege.** Shared permissions are `storage`, `activeTab`, `alarms`,
  and `scripting`; Chromium adds `nativeMessaging`, `offscreen`, `sidePanel`, and `webNavigation`;
  Chromium and Firefox add `identity`.
  `webNavigation` is used for on-demand Agent login, shared-unlock, extension connect and
  capture frame/document identity checks; the Agent path installs no navigation
  listeners or history collection.
  `identity` only opens the sign-in window of an MCP server's provider
  (`launchWebAuthFlow`); it never reads a browser account. Access to the server and
  its provider is an optional host permission, requested per host from the member's
  click. See "MCP servers" in `docs/ARCHITECTURE.md` before touching `src/background/mcp/`.
  Firefox and Safari must not request `nativeMessaging` until their own reviewed
  native bridge adapters exist. Required hosts retain the packaged API origins;
  optional API/panel origins are granted only through extension-owned settings.
  Shared-unlock external patterns are routing only; exact runtime authorization
  and HTTP rollout gates are documented in `docs/SHARED-UNLOCK-CONNECTIONS.md`.
  Palladin does not request `management` and does not inspect installed
  extensions. First-run guidance may explain that overlapping password managers
  can duplicate icons and prompts, but it must never claim detection or repeat
  after dismissal. Browser-owned password and extension settings may be opened
  only from explicit user gestures. `content_scripts` match `<all_urls>` pending
  a dedicated least-privilege review; narrowing this is tracked work, not a
  default to widen.
- Adding a permission or host is a security decision - justify it in the PR and
  keep the base minimal.

## Analytics

General extension telemetry is disabled at a hard release gate. A project key
or injected transport never enables `capture()`. The single exception is the
anonymous site-compatibility report (`ex:autofill:submit-action-missing` and
`ex:autofill:signin-prompt-missing`: bare
public hostname from the browser-authenticated frame, extension version, random
per-event ID, no person profile). Adding any other event or property requires a
new product decision and an updated allowlist; see `docs/TELEMETRY.md`.
Autofill and synchronization remain independent. Login address votes to the Palladin
API are a separate product feature with their own allowlist in the same document.

Follow the Palladin convention `{component}:{module}:{event}` with the extension
component prefix **`ex`** (e.g. `ex:vault:autofill-used`,
`ex:vault:credential-captured`). UI-only events; business logic is tracked by the
backend. **No `*-viewed` events** - screen/tab views are covered generically.

## Conventions

- **TypeScript strict, no `any`.** `interface` for object shapes, `type` for
  unions. Prefer pure, injectable functions (pass `window`/`crypto` in) so logic
  is testable without a DOM.
- **Copy uses a plain hyphen `-`,** never an em dash or en dash. No all-caps in UI
  (no `text-transform: uppercase`) - render strings in the case written.
- **Colors** mirror the web panel `--cv-*` tokens; do not invent brand hexes
  from the current popup CSS cascade, including `redesign.css` overrides.
- **Every user-facing string is localized.** English and Polish catalogs are
  required from the first implementation; never add literal UI copy in a React
  component. Keep popup catalogs and manifest `_locales` in exact key parity,
  use English as the fallback, and add tests for every new locale.
- **Theme follows an explicit `System / Light / Dark` preference.** System is
  the default and tracks `prefers-color-scheme`; a user's Light or Dark override
  is persisted as non-secret UI state. Reuse the web panel `--cv-*` light/dark
  tokens and keep controls readable in both modes.
- **Key/ID display** is always shortened prefix + suffix, never prefix-only.
- Co-locate tests next to source (`*.test.ts`). Every bridge/protocol change
  ships with tests covering the rejection paths, not just the happy path.

## Testing

- `npm test` (single run) / `npm run test:watch`.
- Required coverage for the bridge: valid message accepted; and each rejection
  reason exercised (source, origin, non-bridge, direction, nonce, payload). The
  manifest builder has a smoke test asserting MV3 validity and least privilege.

### Form regressions: mandatory TDD

For every reported form detection, autofill, or credential-capture defect, follow
[the form regression procedure](docs/FORM-REGRESSION-TDD.md). First reproduce the
reported behavior with a fixture faithful to the observed production specimen
(structure, attributes, relevant CSS and event sequence), replacing only sensitive
data and documenting reductions. Obtain a failing assertion before changing
production code. Do not label an invented approximation as a real-site repro.
Reuse the same specimen across user and Agent adapters; record each adapter's
expectations and support separately. Keep the regression test after the
fix. Use real Chromium events for layout, navigation, trusted-action and save
prompt defects; add a relevant negative case when broadening detection. Never
capture real credentials, full authenticated DOM, HAR, cookies or tokens in test
fixtures or reports. A green fixture is not proof that the real website works:
record synthetic and real-site acceptance separately. Use the
[report template](docs/FORM-REGRESSION-TEMPLATE.md).

## CI/CD

GitHub Actions on pull requests to `main`:

- `test.yml` - `npm ci` -> `npm run build` -> `npm test`. Triggered by
  `pull_request` (never `pull_request_target`) and uses no secrets, so it is
  safe to run on fork PRs.
- `codex-pr-review.yml` - Codex-only automated review. It reads PR metadata and
  diff without checking out untrusted PR code, runs Codex in an empty workspace,
  and publishes the formal automated verdict. Claude Code PR workflows are not
  permitted.

**All changes go through PRs** - CI must pass before merge.

## Review guidelines

Report only defects worth changing this pull request for. Every finding must state a realistic trigger and its lasting harm; omit it if you cannot name both. No findings is a good result.

Do not report:

- rare timing or concurrency cases, or chains of independent failures, whose effect a retry, reload or later run repairs;
- hypothetical configurations, future uses or misuse by a trusted operator;
- extra hardening, abstractions, fallbacks, locks or tests without a concrete defect behind them.

Low likelihood never excuses exposed secrets or plaintext, a broken zero-knowledge or authorization boundary, permanent data loss, or a case an attacker can trigger on purpose for a real gain. Report those.

Suggest the smallest fix. If it costs more complexity than the defect justifies, do not report the finding.

## Compatibility file

`AGENTS.md` and `CLAUDE.md` are maintained as complete, byte-for-byte identical
copies. Every change must update both in the same commit and verify with `cmp`.

Pull-request review and remediation automation is Codex-only. Keep the review
rubric under `.agents/` and workflow configuration under `.github/codex/`; do
not add Claude Code PR workflows or `.claude/skills/pr-review` /
`.claude/skills/fix-pr` adapters.
