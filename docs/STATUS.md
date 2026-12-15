# Project status and restart gates

The repository contains development artifacts for one shared extension core:
Chromium-family MV3, Firefox, and a Safari conversion foundation. It includes
canonical Vault Protocol 2 user autofill and explicit write paths. Agent Inject
keeps its separate provider contract and automatically authorizes the official
extension through the browser/platform Native Messaging identity. It remains
pre-production and has no supported production version until every
release gate below is complete.

`main` remains the authoritative product surface. Work starts from current
`main` and arrives through normal review; historical prototype branches are not
release candidates.

## Approved workspace redesign in progress

The redesigned light/dark workspace adds in-extension grant review/approval,
encrypted Entry sharing and organization logs. It is not release-ready: the
additive shared SDK API must first be reviewed and released, then pinned from the
registry with a clean-install build. See [workspace implementation and validation](EXTENSION-WORKSPACE.md).

## Federated sign-in methods in review

Remembering an external service's "Continue with Google/Apple/Microsoft/GitHub/
Facebook" method and provider account is implemented with synthetic Chromium
acceptance. Real-provider acceptance remains open; Firefox and Safari are
unsupported until their sender gate has a document identity. See
[federated sign-in methods](FEDERATED-SIGNIN.md).

## Automatic panel connection in review (CVT-815, CVT-817)

A fresh Chromium install connects itself to the unlocked web panel after the
onboarding tutorial and shows "Connected as <e-mail>" with "Not my account".
Unit tests run the contract's positive and negative vectors through the worker;
end-to-end acceptance with the backend and web panel is open, and the release
depends on `@palladin/crypto` 0.20.0-rc.1. See [extension connect](EXTENSION-CONNECT.md).

## Shared unlock implementation in progress (CVT-583)

The common Popup/Side Panel Settings surface now reads/writes the one Identity
account preference through the worker. It supports ON/OFF, explicit retry after
failed/CAS writes and authenticated settings while keys are locked. The worker
uses a token-only own-session lease and immediately pauses pending handoffs on
set; late results cannot escape a local pause or change the next account. Live
Settings and the verified Web/Extension route refresh preferences through their
own Identity session, value-free hints and bounded polling outside Settings.
As of 2026-09-15, the owner chose a compact, always-visible Shared unlock row:
name, short description and a centered toggle. Local pairing status and
Disconnect/Reconnect controls were removed from Settings. Signed-out state is
neutral, with no Retry action. Full browser acceptance remains incomplete;
this is not release acceptance for shared unlock.

The worker has a typed Identity API client, generated provider/consumer fixtures,
cryptographic member-key recovery and a one-shot receiver transaction using the
real session installer. It consumes and commits its own Identity session, rejects
substituted crypto/route bindings, cleans incomplete late issuance and preserves
a completed session after peer/ACK loss. Lock/logout/manual/new receiver cancel
pending work and wipe temporary keys synchronously.
Installation owns only the receiver's tokens, retains inherited idle/absolute/
offline ceilings and rejects lock/logout, cancellation, environment/account
changes and stale asynchronous results. Durable storage contains the ordinary
password-sealed own-session envelope; MK and recovered private keys stay in RAM.

The source transaction now creates a one-shot extension-to-Web operation from
its own live session and authority, verifies the receiver immediately before
synchronous send, and cancels on local lifecycle or token rotation. It does not
renew activity or persist keys.

A worker-owned nonsensitive link store now retains one exact scoped ID, known
barriers and pending closing decisions through session logout/restart. Source
preparation rechecks current Identity preference and link before activation;
local pending actions/revocation stop it. Browser dispatch, delivery of closing
intents and explicit reconnect are still pending integration.

Manual login/password unlock now prepares fresh own Identity authority, including
TOTP proof cleanup and failure fallback. These components are not yet connected to
the browser messaging runtime. Verified Web/Extension routing, inherited source/own activity handling, durable link/preference
coordination, UI and the full platform matrix remain open release gates. The
platform probes prove only their recorded browser signals, not the feature.

An explicitly configured Chromium worker now has a browser-authenticated
hello/ready channel with exact environment/document gates, navigation retirement
and server-change suspension. Nine local actual-product Chromium checks passed;
this channel does not yet invoke the session/crypto components or supply the Web
application adapter. Other browser/OS/distributed-artifact acceptance remains open.

## Local API key/card capture implementation

Proactive capture now has a local explicit-review flow using the native side
panel/action popup and encrypted canonical Entry creation. It is covered by a
synthetic Chromium corpus; this is not real-provider, Firefox/Safari or card
production release acceptance. See [capture behavior and acceptance](SECRET-CAPTURE.md).

## Development baseline

- One buildable source tree with a locked dependency graph.
- The shared cryptographic dependency is the exact public registry release
  `@palladin/crypto@0.7.0`, published from signed tag `v0.7.0` with npm/Sigstore
  provenance. No temporary Git SHA or extension-local crypto wire remains.
- CI and local tests cover messaging, session lock/wipe, ciphertext-only cache,
  canonical writes for credentials, keys, scripts and cards, domain matching,
  credential/card fill, payment-field
  exclusions, exact-document Login navigation, public catalog icon rendering,
  Vault-name list context, isolated closed-Shadow-DOM login suggestions, Agent fill,
  replay rejection, BFCache port restoration, manifest
  CSP validation for the bundled crypto WebAssembly, and logging redaction.
- One Chromium artifact targets Chrome, Edge, Brave, and Opera; Firefox and
  Safari use manifest overlays over the same core.
- The popup defaults to the production API. Settings can select staging,
  localhost, or an HTTPS self-hosted API through an exact optional host
  permission. A change signs out and clears the local encrypted cache, and
  stored session tokens and pending TOTP challenges are bound to their issuing
  API URL. A generation barrier drains old-host operations before the durable
  switch and serializes exact-origin permission cleanup.
- English and Polish cover the complete popup and manifest metadata. Language
  defaults to the browser UI language (English fallback) with an explicit
  override. Theme defaults to the system color scheme and supports persistent
  Light/Dark overrides using the web panel's reviewed `--cv-*` tokens.
- A fresh installation opens one EN/PL full-page onboarding tab explaining that
  overlapping password managers can duplicate icons and prompts. It offers an
  explicit link to browser-owned extension settings and is not repeated on
  updates; the popup opens directly to sign-in. No target requests
  `management`, enumerates installed extensions, or claims that a competing
  manager was detected.
- Copy is available only in the Chromium artifact, where the reviewed offscreen
  TTL wipe exists. Firefox and Safari hide Copy and reject copy commands before
  decrypting a value.
- Card storage/autofill supports cardholder, PAN, expiry, billing, and notes.
  Canonical custom fields stay neutral and are never inferred as payment
  authentication data; there is no dedicated field or heuristic for it.
- The Native Messaging host name and authenticated session framing are explicit
  and tested. On macOS Google Chrome, the host manifest allowlists exactly the
  compiled Palladin extension origin. Before opening the host identity or local
  socket, the Runtime requires Chrome's browser-authored exact origin argument
  and validates the direct Google-signed Chrome parent process.
- The extension connects independently of Vault, account, profile, popup, and
  lock state. The host announces only its public signing key in a strict
  `session.offer`; the extension keeps it in memory for that port, verifies the
  hybrid-signed X-Wing transcript (`palladin.inject-provider.v2`; v1 hosts are
  rejected), and then uses ordered AEAD frames. It persists no
  Runtime key, fingerprint, intent token, or other pairing state. Startup removes
  obsolete pre-CVT-562 pairing records without reading or migrating them.
- One owner-only local socket admits at most one Native Messaging host process.
  A missing provider or competing second host fails before any Agent credential
  is requested. The Runtime sends a value-free `prepare` first and opens the
  Agent profile/grant/credential only after exactly one admitted extension
  reports `ready`. Plaintext and TOFU fallbacks do not exist.
- Chromium Extension ID does not distinguish a Web Store install from an
  unpacked build reusing the public manifest key. On 2026-09-24 the owner accepted
  Google-signed Chrome plus its exact compiled extension origin as the first
  Chrome/macOS Agent Inject trust boundary. Local same-ID extension/profile
  replacement is outside that boundary: such an extension can receive values
  from an approved Inject operation and remove its own page checks. The host
  still verifies its signed Chrome parent before state/secret access and binds
  the signed session to the browser-supplied origin. Grants, approvals, secure
  storage, version policy, encrypted transport and trusted-extension page checks
  remain required. Independent store-artifact attestation is future hardening,
  not a current guarantee. Release acceptance still requires an updated signed
  macOS Runtime and installed-browser tests of the exact builds; the extension
  package alone does not establish production Agent Inject support.
- Development compatibility targets current Chrome, Chromium, Brave, Edge, and
  Opera MV3 builds. Store certification and version support are not yet claimed.
- Inline login suggestions are implemented beside standard username/email
  controls whose owning form also contains a usable password field. Standalone
  email or username forms do not receive a launcher. The menu receives only
  exact-host and same-registrable-domain
  Credential presentation data (label, username, domain, Vault and match scope),
  never a password/TOTP/custom value. Related-host accounts are labelled and
  require a one-shot explicit entry choice; they are never auto-selected. While
  unlocked, an empty standard form is intentionally filled once with the first
  exact-host account without requiring focus or a user gesture. A successfully
  selected exact account is preferred for that exact host until lock, using
  memory only; otherwise name ordering determines the first account. Automatic
  fill never submits or overwrites an existing value. See
  [`AUTOFILL-POLICY.md`](AUTOFILL-POLICY.md). Scripted focus alone cannot
  repeat or submit a fill. A separate
  explicit enter-arrow action fills and submits the owning form. The final
  pre-write gate remains bound to the exact live host, document, and isolated-
  world identity of the discovered username/password/form tuple.
- Repeated website entries are grouped by host. Expanding a group decrypts only
  its usernames for transient extension-owned display and shows each account's
  Vault; the collapsed group shows only its login count and the persistent
  metadata cache remains username-free. Long lists append 100 grouped rows at a
  time as the user reaches the end.
- Vault synchronization uses strict value-free SignalR invalidations for
  targeted authenticated REST delta fetches. Duplicate/out-of-order hints are
  coalesced, equal-version removal tombstones dominate updates, and reconnect
  or unlock performs a full all-Vault repair. The 15-minute unlocked alarm is a
  repair fallback for MV3 suspension or transport loss, not routine polling.
  Active-tab navigation only rebuilds the local site projection: it preserves
  list UI state and does not start another backend sync.
- The extension consumes frozen Vault Protocol 2 / Current Entry Sync Policy 2
  fixtures from `palladin-protocol` commit
  `f0d1563cf04eb790b5b8e3b28f974a6301338100`. Snapshot and delta carry one
  atomic current-member item (`EntryKey`, `MemberIndex`, `MemberSecret`) plus an
  independently bound finite access context and current Member Vault-key
  wrapper. The ciphertext-only IndexedDB cache is profile-partitioned, capped at
  512 MiB and safe across MV3 restarts; fill/reveal/copy/TOTP perform no Entry
  HTTP request. Exact expiry, clock rollback beyond five minutes, access loss,
  reset and cryptographic binding failures purge or replace the affected Vault
  fail-closed. Lock wipes keys but retains unexpired ciphertext; logout removes
  that profile and changing server clears all profiles. Policy `disabled`
  permits only a connected, unlocked, memory-only generation and discards it on
  disconnect, lock or worker retirement.
- A completed inline fill retains only a session-memory head freshness marker.
  If a later synchronized head changes, the page gets a localized “fill again”
  notice; Palladin does not overwrite the already-filled values or auto-submit.
- Add entry writes neutral text, multiline, and concealed custom fields through
  the same canonical Protocol 2 path, with Agent access defaulting to `never`;
  users can reorder those fields without changing canonical IDs or values.
- A Credential exposes one primary **Log in** action: it fills and submits the
  current exact HTTPS form when available, otherwise opens the stored host and
  fills and submits the new browser-authenticated document. Ordinary **Fill**
  paths never inherit this submit intent. Entry management is a separate extensible row
  beginning with **Open in Palladin**; the duplicate Credential **Fill** action
  is not shown.
- The complete Vault can run in a persistent Chromium side panel or Firefox
  sidebar through target-specific manifest/API adapters over the shared App.
  The popup remains the compact launcher and exposes a localized user-gesture
  control to open the panel. Safari intentionally retains the popup. Installed
  store/browser certification remains a release gate.
- An open side panel participates in the same value-free 20-second liveness
  channel as content scripts, preventing routine MV3 retirement from discarding
  memory-only keys while the user is actively using the panel. It does not reset
  the configured auto-lock deadline.
- Session and keys remain fail-closed. Compatible worker retirement, Reload,
  update, disable/enable, and browser restart preserve account sign-in only as
  one authenticated, password-sealed `storage.local` envelope. Tokens are
  ciphertext and keys remain memory-only, so reopening returns to **Locked**,
  never **Unlocked**. Wrong passwords preserve a valid envelope; unsupported,
  expired, foreign-runtime/server, or verifiably tampered envelopes fail closed.

## Additional gates for any release

- independent security review of the consolidated implementation;
- threat model updated from observed code rather than prototype assumptions;
- reproducible production build and reviewed store manifest;
- dependency audit, SBOM, artifact hashes, and build provenance;
- browser-store signing, update, rollback, and incident-response procedures;
- end-to-end tests against a compatible public Palladin API contract;
- installed-browser tests covering official ID, wrong ID, direct host launch,
  fake host, multiple browser profiles, and prepare-before-decrypt;
- release notes that distinguish implemented behavior from future work.

Until every release gate is complete, documentation and UI must continue to use
experimental language and must not ask users to trust the extension with real
credentials.

### Shared-unlock late receiver response

An available late successful commit can now reach the receiver's own-lineage
cleanup observer before cancellation rejects it. The separate cleanup method
revokes only that new own refresh lineage on its original API within two seconds;
it never calls group logout or replaces the active client session. Focused negative
tests reproduce the previous dropped-body behavior and cover abort/server changes,
body loss, no retry and an unresponsive transport. Browser receiver wiring remains
in progress, so this API support alone is not automatic session cleanup in the UI.

## Telemetry

The extension ships without active analytics. Setting a project key or attaching
a transport does not enable capture, identifiers or an event queue. See [telemetry policy](TELEMETRY.md).
