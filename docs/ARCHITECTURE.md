# Architecture

This document describes the implemented development architecture. It is not a
claim that the extension has passed its production release gates.

## Trust boundaries

```text
untrusted page main world
          |
          | narrow, validated window messages
          v
isolated-world content script
          |
          | typed extension messages
          v
background service worker  <---->  extension popup
          |                              |
          | Native Messaging             | HTTPS API
          v                              v
Palladin local runtime              Palladin services
```

The popup owns only non-secret presentation preferences. `language` defaults to
the browser UI language and `theme` defaults to `prefers-color-scheme`; explicit
EN/PL and Light/Dark overrides are persisted in `chrome.storage.local`. Runtime
copy comes from exact-parity locale catalogs, while manifest/store-facing copy
uses MV3 `_locales`. Theme tokens mirror the web panel and never alter the
worker's session, key, or authorization state.

The popup component and sizing standard is documented in [POPUP-DESIGN.md](POPUP-DESIGN.md).

### Shared unlock completion in Popup and Side Panel

The single-use automatic receiver emits a completion only after its own committed
installation, while its own installed keys/limits still match. The worker selects
at most one already connected, visible Popup/Side Panel over the private
`palladin.shared-unlock.notice.v1` Port. Registration requires the browser sender's
own extension ID, no content tab and an exact product surface URL. It accepts only
strict visibility messages; it never receives session state or key material.
There are at most32 registrations and no stored completion, operation identifier,
delivery retry or later replay. Failed delivery does not select a second surface.
Generic unlock/lock hooks clear presentation; only the automatic receiver emits
success. No message calls activity/refresh or renews session limits.

The shared React App displays the exact PL/EN text in a polite status region for
four seconds without moving focus. Hidden surfaces, delivery at least two seconds
late, worker disconnect and a newer lock discard it. Remount/reconnect never
replays an old notification. A private Port reconnects after worker loss without
sending keepalive or activity traffic. Popup and Side Panel reuse this component;
no additional Safari surface is introduced. Worker restart loses all notice state.

The surface session hook also fences initial reads and manual login/unlock/TOTP/
lock/logout results against newer worker events and newer local actions. A late
result cannot change a newly locked/signed-out screen back to unlocked. This UI
ordering is not key custody or an authorization boundary; the worker remains
authoritative. Tests use real receiver crypto and SessionManager, and the shared
App in both hosts with a real notice distributor over synthetic browser Ports.
They do not replace native Identity/MK/Entry or browser-matrix acceptance.

Both unlocked native surfaces observe worker loss through the existing private
liveness Port. Disconnect discards their old vault projection and pending UI
challenge, then rereads authoritative `session/status`; it does not infer a session
state from the liveness control or call lock/logout. The UI revision fence rejects
late results from the old worker. Reconnection and value-free pings never renew
idle/absolute limits. Invalidated extension contexts do not reconnect.

- The page main world is controlled by the visited site. It is never a trust
  anchor, even if a message contains a nonce that page scripts can observe.
- The isolated-world script validates shape, direction, frame, origin, and
  session context. It should receive a plaintext value only for an approved,
  immediate fill.
- The background service worker owns session and authorization gates. A page
  message alone can never authorize secret access.
- Security-relevant confirmation belongs to extension-owned UI. A visited page
  must not be able to read, restyle, or overlay it.
- Login-field suggestions are rendered beside a username/email control only when
  its owning form also contains a usable password field. A standalone email or
  username form never receives a Palladin launcher. The isolated content script
  renders the launcher inside a
  closed Shadow DOM. Page CSS/DOM cannot traverse or restyle its internal
  controls; a hostile page can remove or cover the host, which only makes the
  affordance unavailable. The launcher sits before the page's own controls at the
  trailing end of the field, such as a password visibility toggle. Before selection it contains the entry label,
  username display value, normalized domain, and Vault name, but never the
  password, TOTP seed, notes, or arbitrary fields. Exact-host entries are listed
  first. Sibling hosts under the same registrable domain may be presented as
  related-site candidates, but they are never auto-selected and require a
  closed-surface click on that specific Entry for that one operation. The
  username is decrypted only while unlocked and only after the worker has
  established a browser-authored top-frame sender; its temporary MemberSecret object is scrubbed immediately
  after the display value is copied. While Palladin is unlocked, detection of a
  standard empty login form intentionally performs one fill-only operation for
  the first exact-host match without requiring focus, a click, or browser user
  activation. A successful exact-host selection becomes preferred for that
  exact host until the session locks; otherwise the deterministic name-sorted
  first match wins. This preference exists only in service-worker memory and is
  never persisted as a cleartext browsing/Entry history. Existing field values
  are never overwritten, related hosts never enter the automatic path, and
  passive autofill never submits the form. This deliberate product boundary is
  specified in [`AUTOFILL-POLICY.md`](AUTOFILL-POLICY.md).
  Selecting an item sends a
  typed request back to the worker; the worker revalidates the browser-authored
  top-frame sender, HTTPS origin, registrable-domain relationship, tab and
  document before it decrypts and dispatches one immediate fill. The request
  carries a value-free isolated-world target identity, and the final handler
  requires the same rendered username, password, and owning form to remain
  eligible before each DOM write. A related-site operation is rebound to the
  exact live host for the isolated-world pre-write check. The page cannot
  request an entry by itself or
  cause automatic form submission.
- The same extension has two separate callers: user autofill and Agent Inject.
  User autofill never authorizes Agent access. For Agent Inject, the Runtime
  authenticates the receiving extension before credential access: Chrome must
  supply the exact compiled extension origin from `allowed_origins`, and the
  native host additionally validates its direct Google-signed Chrome parent.
- The extension does not authenticate through a Palladin account, profile, or
  key. It is only the browser-controlled bridge to the exact tab/document. It
  stores no host key, fingerprint, or pairing intent. Obsolete pairing records
  are deleted on startup without migration.
- The Native Host owns an installation-scoped signing identity only for the
  encrypted host↔extension session and mutually authenticated local CLI↔host
  channel. It announces the public key in a strict, value-free `session.offer`;
  the extension keeps it only for that Native Messaging port and verifies the
  hybrid Ed25519 + ML-DSA-65 signature over the X-Wing session transcript. This session-local check is not the authority
  that lets the Runtime release a credential—the browser/platform identity
  boundary is.
- A disconnected authenticated host is replaced immediately, including its idle
  timeout, without restoring the previous prepared operation. Repeated authenticated
  crashes may trigger at most one immediate recovery per 30 seconds; a successfully
  delivered terminal Inject result retains its immediate handoff. Authentication or
  protocol rejection does not gain immediate recovery. A handshake that reaches
  its 10-second timeout gets a fresh attempt immediately: the timeout itself
  throttles retries, and adding an alarm delay would exhaust preparation time.
- After other host failures, the extension schedules a new connection attempt in 30
  seconds, including after repeated failures. Chromium requires version 120 or newer
  for this alarm interval. This leaves room for the authenticated
  handshake inside the CLI's 45-second credential-free preparation wait. Worker
  startup shortens legacy alarms scheduled farther ahead; ordinary wakes preserve
  an already bounded alarm rather than postponing it. Chrome may delay alarm delivery,
  so this is a scheduling bound, not a wall-clock guarantee. Failed credential-bearing
  operations are never replayed by reconnect.
- The owner-only local socket has one exclusive listener, so at most one host
  process can be the provider for an Inject operation. A missing provider or a
  competing host fails before credential access. Uninstall revokes the lifecycle
  token and linearizes against in-flight forwarding.
- Playwright and AgentBrowser use their own provider adapters and do not connect
  to this extension.

## Automatic connection to the web panel (CVT-815, pre-release)

A fresh, signed-out Chromium install connects itself to the unlocked panel of
the same profile after the onboarding tutorial (extension connect v1). The panel
opens an `externally_connectable` Port; the worker (`src/background/extension-connect/`)
accepts it only from the browser-verified top document at the configured panel
origin, rechecks the current document with `webNavigation.getFrame` before every
sensitive step, generates the one-time X-Wing key in the shared crypto core,
opens the envelope against independent configuration and browser values, redeems
the grant over its own TLS request and installs its own session through
`SessionManager.beginExtensionConnect`. Failure after redeem revokes that session.
The onboarding completion screen renders the worker's phase over the private
`palladin.panel-connect.ui.v1` Port. No manifest permission was added. Channel,
eligibility, rejection conditions and stored markers:
[EXTENSION-CONNECT.md](EXTENSION-CONNECT.md).

## Secret lifecycle

1. Establish an authenticated Palladin session without persisting plaintext
   bearer credentials. Durable account continuity uses one authenticated
   `palladin.session.sealed.v1` envelope in `storage.local`: XChaCha20-Poly1305
   protects the tokens, an HKDF-SHA-256 subkey is derived from the master key,
   and canonical AAD binds the exact API URL, account, extension runtime,
   Identity KDF context, wrapped private key, and lifetime. Refresh rotation is
   two-phase (`refresh-pending` before the request, then an atomic durable active
   replacement before publishing the new tokens in memory), so a crash or write
   failure cannot silently retain an uncommitted rotated session. A transport
   failure or HTTP 429 restores the prior sealed active envelope and keeps the
   unlocked session retryable; an explicit refresh rejection still clears the
   session fail-closed.
   Password authentication runs only the Secret Key profile
   `identity-argon2id-account-secret-v2`, with strict bootstrap/account-state
   binding; the member key is X-Wing (`palladin-xwing-v1`). A password-only
   `identity-argon2id-password-v1` account fails closed as `upgrade-required`
   before any derivation or request: such accounts are re-created and their data
   imported from a `palladin-json` export, never migrated in place. Unknown
   emails receive a same-shaped deterministic pseudo AccountId and salt under
   the current profile. A browser without the account's Secret Key derives and sends nothing:
   the popup offers the `recipient-shows-qr` device pairing (one-time X-Wing key
   in worker memory, SAS, five-minute session, ciphertext-only relay) or PSK2
   entry from the Emergency Kit. The received Secret Key stays in worker memory
   until the private-key unwrap proves it, then lives only in the device wrapper
   (step 3). A pending TOTP
   challenge owns only its derived master key in worker memory, is bound to the exact API
   URL and lifecycle generation, and is wiped on cancel, logout, server change,
   failed completion, or a five-minute worker-owned expiry; the popup never
   retains the master password beyond the open sign-in form.
2. Keep cryptographic keys only in service-worker JavaScript memory. A worker
   restart loses them and restores a compatible account only as locked; explicit
   lock and logout wipe them immediately. While the
   session is unlocked, isolated content scripts and open native popup/side-panel surfaces
   send a private, value-free liveness ping every 20 seconds. After explicit popup unlock, a fixed
   `activeTab`/`scripting` bootstrap installs that same heartbeat in the current
   top frame if it was already open before an unpacked install/reload. It has no
   DOM or secret payload. This prevents Chrome's routine idle retirement when
   the popup closes or the active tab changes, but never carries key/token/user
   state, never enters the page-facing bridge, and never calls the activity path
   that extends auto-lock. Browser/worker termination remains fail-closed.
3. Persist the sealed authentication envelope in `storage.local`, and canonical
   Vault ciphertext envelopes plus structural sync cursors in IndexedDB. Decrypt
   only at the latest point required for a user-approved operation. Obsolete
   plaintext session records are deleted without migration. The one explicit
   exception is the Secret Key: AES-256-GCM ciphertext under a
   non-extractable WebCrypto key in the extension-origin IndexedDB
   (`identity-kdf/v3` browser device wrapper). It opens nothing without the
   master password. The record is addressed and authenticated by the enrolling
   API origin together with the account ID, because a server names the account ID
   itself in the anonymous login bootstrap: for any other origin the browser
   behaves as a new device and sends no credential. A record written before
   origins were kept unlocks a stored session locally, which binds it to the
   session's API origin. A sign-in uses it only for the single origin it can
   belong to: the packaged server, when no other was ever configured
   (`palladin.server.unbound-secret-origin.v1` keeps that fact after another
   server is added). Otherwise its server is uncertain and the sign-in asks for
   the Secret Key. Sign-out keeps the record, so signing in again to the same
   server on this browser needs only the password; only Settings > Account > "Remove account from this
   browser" (`session/removeAccount`) deletes it and signs out. Shared unlock from the web panel
   transports the master key and does not use it.
4. Bind preparation to the active tab and browser-issued top-frame document ID,
   then validate the isolated page-load ID, exact HTTPS origin, registered
   domain, and authorization again immediately before filling.
5. Drop plaintext references after use and clear temporary byte buffers where
   the platform permits it.

The extension uses the shared Palladin cryptographic package for canonical Vault
Protocol 2 envelopes and the Inject secure session. Cryptography is not
reimplemented in popup, content-script, or service-worker handlers. Extension
pages allow the narrow Manifest V3 CSP source `wasm-unsafe-eval` solely because
that reviewed package instantiates its bundled WebAssembly module; generic
`unsafe-eval`, remote scripts, and remote WebAssembly remain prohibited.
Entry icons use the selected API's immutable public-content route by catalog
asset ID and revision. The URL embedded in decrypted presentation is never
fetched. The unlocked surface reads the server configuration once, fetches PNG
bytes without credentials, referrers or redirects, bounds each image to 1 MiB,
and renders a local blob. Unmount aborts requests and revokes blobs. The
`img-src` CSP accepts only local resources, data and blobs; self-hosted APIs use
the existing exact-origin permission granted when choosing the server, with no
S3/CDN host permission. Deploy the backend content endpoint before these clients;
unavailable images fall back locally without retry or catalog metadata lookup.

New captured, generated-password and manually added Credentials resolve the exact
public hostname through the authenticated website-icon catalog before sealing
MemberSecret and MemberIndex. Only the hostname leaves the client, never the
page path, query, username or password. Pending catalog jobs are polled within a
five-second budget; failed/unavailable icons do not prevent credential saving.
Password updates preserve the existing icon. Capture rechecks authorization after
catalog preparation; manual creation rejects a changed unlock session. Existing
entries without icons can use the web panel's explicit missing-icon repair flow.

## Messaging contract

Messages should form a discriminated union with runtime validation at each
boundary. Protocol changes require tests for valid messages and for rejection
of wrong source, direction, frame, origin, nonce, type, payload, and session.

Messages must carry the minimum data needed for one operation. Broad state
snapshots and generic `unknown` payload relays make review harder and are not an
acceptable extension point.

Inline user autofill uses a separate `palladin.inline-autofill.v1` message
family. A list response is password-free and contains exact-host entries plus
explicitly labelled related-host Credential presentation fields, including the
username needed to distinguish multiple accounts. A fill request carries the
selected Vault/Entry IDs, exact/related scope and the
isolated-script page-load document ID. The service worker additionally requires
the browser-provided sender document ID and reconstructs the exact active target
instead of trusting any tab, origin, or URL supplied by page content.
When the session is locked or signed out, the closed-shadow menu can open the
browser-owned Palladin toolbar popup directly from the user's click. This command
carries only the document binding and never a credential value.

Field focus keeps empty exact-host suggestions and unavailable responses hidden;
clicking the shield explicitly may display the empty or unavailable state. The
chooser displays Entry and Vault names without generated identifiers or ordinal suffixes. Stored public
asset icons resolve to bounded PNG bytes in the worker from the selected API
only, never from the decrypted URL or the visited page. Settings displays the
installed manifest version in both compact and split views.

Chrome closes long-lived extension ports when a page enters the back/forward
cache. The isolated content script consumes that expected disconnect and opens
a new typed port when the preserved document is restored. The normal
top-frame/document/origin checks still apply to every fill after reconnection.
The same typed Port receives only a coarse worker-owned liveness control. Pings
exist exclusively while the worker reports `unlocked` and receive no response,
so a visited page cannot infer unlock state from bridge traffic.

Agent Inject uses the `palladin.inject-provider.v2` session. The Native Host
first sends a value-free `session.offer` with its hybrid Ed25519 + ML-DSA-65
public key; the extension keeps that key only in memory and answers
`session.open` with a fresh X-Wing public key. The host encapsulates once and
signs a `session.ready` transcript that binds the browser extension origin, both
nonces, the X-Wing key and ciphertext, and the announced signing key. All
prepare/inject traffic then travels only in sequence-checked AEAD `secure`
frames whose application messages keep the `palladin.inject-provider.v1`
schema. A v1 session is rejected (`native-host-protocol-unsupported` in the
worker log) and retried only on the normal reconnect alarm; the Runtime and the
extension must be released together. The Runtime
sends `prepare` before opening the Agent profile, grant, or credential. A browser framework supplies the
`targetTabId` and exact `targetUrl` snapshot during secretless preparation. The
extension independently resolves only that WebExtensions tab ID, requires the
observed top-frame URL to match, and pins its document ID. Live detection may
select the sole direct same-site HTTPS login frame under the bounded rules in
[Agent live login](AGENT-LIVE-LOGIN.md). In that case `currentUrl` is the child
credential document; its browser document ID is the dispatch destination while
the outer tab/document remain pinned. It re-resolves that same tab and validates
replay state, document, HTTPS origin, and the authenticated
runtime-provided target domain before fill and before submit. Every fill message
also carries the expected isolated-world page-load document ID, which the content
script checks before its first DOM write. The routing pair is never authorization.
The isolated-world visibility gate ignores only the exact extension-owned inline
surface objects registered in the current controller. It still rejects any page-owned
or otherwise foreign overlay; a page cannot bypass the gate by copying an element name
or marker. It returns only a value-free outcome. The declarative payload remains
`form+values`; there is no CDP transport. `palladin browser uninstall --confirm`
revokes active host sessions and removes the manifest. Production host
packaging and installed-browser validation remain release gates, so this path is
not enabled in release builds today.

Manual Add entry uses one canonical write command for Credential, Key, Script,
and Credit card. Every extension-created field defaults to `never` for Agent
disclosure; granting access remains an explicit management action. Custom-field
order is part of the canonical plaintext and the up/down UI moves existing
objects without regenerating their IDs. A Credential has one primary `Log in`
orchestration: fill and submit the current exact HTTPS form first, fall back to
opening the stored host only on `no-form`, then fill and submit its bound form,
and never turn a target/security failure into navigation. Submit is an explicit
boolean on the strict worker-to-isolated fill message; only `Log in` sets it,
while ordinary fills, generator fills, card fills, and automatic fills set it to
false. Editing
uses the add-entry form over two worker commands, `workspace/entry-edit-load` and
`workspace/entry-edit-save` (`src/background/workspace/entry-edit-actions.ts`). The
load gives the form every value of that one Entry, after a click and only to a member
who may manage the Vault. The save names the revision the member saw; a newer one is
refused, never overwritten. Values the form does not show are kept as stored, and every
active Agent access is sealed again in the same request, for a Key also that of the MCP
servers using it. Other heavy entry management uses an exact Vault/Entry deep link in a
separate action row that can later accept actions such as Share. User card
fill is a separate explicit popup action. It maps canonical card data
only to standardized `cc-name`, `cc-number`, expiry, and explicitly billing
address autocomplete fields. It does not infer payment fields from labels or
generic custom fields.

Copy is exposed only on Chromium, where an offscreen document performs the
reviewed TTL clipboard wipe. Firefox and Safari hide the control, and their
workers reject copy reveal/arm commands before requesting plaintext.

## Browser permissions

The manifest is security-sensitive source code. Every permission and host must
have a documented consumer and threat analysis. Prefer temporary `activeTab`
access and narrow hosts over persistent access. A proposed `<all_urls>` content
script requires explicit security review and is not an assumed default.

`scripting` is used only after the user explicitly opens the popup and unlocks:
it installs the fixed value-free liveness bootstrap in the active top frame so
an already-open page can keep the in-memory worker session alive. It never
injects a secret or arbitrary source.

The production, staging, and default localhost API origins are install-time host
permissions. An HTTPS self-hosted origin or `127.0.0.1` is requested only after
the user submits its exact URL in extension-owned Settings; the service worker
checks that permission again before committing the change. HTTP is rejected for
every non-loopback host. The persisted setting contains only the normalized,
non-secret API base URL. A changed URL first terminates the current session,
removes the sealed account envelope, wipes in-memory keys, and clears the
ciphertext cache. Session tokens carry the
exact issuing API URL and are rejected and cleared if they do not match the
current server, so a token can never cross a server boundary.

The service worker owns a generation/lease barrier for this transition. Login,
TOTP, refresh, popup Vault commands, capture writes, unlock refresh, and periodic
sync hold a lease across the complete operation. A server mutation closes new
admission, drains the old generation, invalidates any background-owned TOTP
challenge, logs out, clears every IndexedDB ciphertext-cache partition, commits
the new URL, and only then reopens admission. Server-origin optional permission
cleanup runs inside the same serialized transition; popup contexts never remove
host permissions from stale pre-change state.

### MCP servers

Adding an MCP server is the only feature whose requests go to hosts a member types.
`src/background/mcp/` holds all of it, in the worker. The popup gets display data
(`McpAddView`); it never gets a token, a key, a header value or a query value back.

Why `identity`: an OAuth sign-in needs a page of the provider and a redirect address
that only this extension receives. `launchWebAuthFlow` gives both without a tab the
extension would have to read. `getAuthToken` and `getProfileUserInfo` are not used, and
the code asks for no `identity.email`. Safari has no confirmed equivalent, so the form
refers to the web panel or the CLI.

Why optional hosts: without access to a host the browser may send a request but hide
its answer. A token or code must never be spent like that, so the worker checks access
before every such request. The popup asks for exactly the hosts of the next step, from
the click. A match pattern has no port, so the permission covers every port of a host.
Access granted for a server that is not saved in the end is given back.

Rules the code enforces, each with a test against a hostile provider:

- Only `https:` addresses with a public host name, decided by the crypto core. A browser
  does not show what a name resolves to, so a public name that points to a private
  address is not detected.
- A request with a token, key, code or extra header follows no redirect, sends no
  cookies, and has a size and a time limit. A token goes to the origin of the server only.
- `issuer` and `resource` must match exactly; `state`, PKCE S256 and `iss` are checked
  before the code is sent. A provider that does not name itself in its answer may use
  only endpoints of its own origin.
- The public metadata document identifies this client only where the provider returns
  `iss`. Otherwise each sign-in registers its own client. The address of the document
  comes from the connected backend; a build has no default.
- The flow lives in worker memory. A lock, a server change or a stopped worker ends it.
  Nothing of it is written to `chrome.storage`, and errors carry codes only. Tokens that
  will not be used are revoked at the provider.
- The server, its new key, tokens, policy and tool list are sealed and stored in one
  request. A request with an unknown outcome is repeated with the same bytes.

Reconnecting a stored server asks for exactly the stored scopes, issuer and resource, and
follows one order: sign-in, server-side lease, revocation of the old session, exchange of
the code, save. The lease returns the newest tokens and keeps every other client from
renewing them meanwhile. A provider that does not confirm the revocation leaves a warning
in the details. Another account is stored only after the member confirms it; until then,
and after a refusal, its tokens exist in worker memory only and are then revoked. New
tokens are the only copy, so a save that may still succeed is repeated for ten minutes.

An edit applies to the Entry revision the member saw. A new address of a sign-in, or
another kind of authentication, goes through the same steps as a new server: the Entry
changes first and drops the stored tokens, so an old token never reaches a new address.
The replaced session is then ended at its own issuer; when that fails, the details show a
notice. A server with an API key is saved in place. The same key, and any extra header,
goes to another origin only after the member has seen both hosts and the header names and
has answered; the worker refuses the edit without that answer, and contacts the new host
only after it. The popup shows every address without the values of its query, which can
carry a secret.

Before the worker seals a new revision or an Agent package, the Entry and Key revisions an
API answer claims must equal the verified local copy. The highest revision an account has
opened or saved is stored per Entry, Palladin origin and account in its own IndexedDB
store. It outlives a lock, a worker restart, a sign-out and every new snapshot or rebuilt
cache, because a server can cause all of them. An older revision is shown with a warning,
but nothing can be changed or granted from it; the same applies when the highest revision
could not be stored. Work without a member's action synchronizes first and signs nothing
when the revisions differ. Every Agent package comes from the members' copy of the grant
scope under the Vault key, which names the Agent, its key and the end of the access:
another Agent or key stops the whole save, and an expired access gets no new package. The
core opens that encrypted copy itself and keeps its tool scope; only a member's scope change
in the grant detail (VaultManage and GrantManage) names another scope, for the same Agent,
expiry and use count. An MCP access revoked here is recorded per Palladin origin and account
next to the revision floors and survives a sign-out; no reseal on this device includes it,
whatever the server lists, until this device's own state key rotation without it is stored.

The web panel can hand a server over with `palladin.mcp.handover.v1`: an address and a
name, or the IDs of a stored server. Any script of the page can send that, so it is a hint
and grants nothing. The worker answers only the live top frame of the active panel, judged
by the browser's sender data, and gives every other page no answer at all. Extra fields
are refused, so no header, key or token can come this way. An address waits in worker
memory for two minutes, uncontacted, until the member continues in the extension; it never
replaces a server the member is adding. The answer about a stored server is the same
whether the Entry exists or not.

After an unlock the worker synchronizes and then, after a random delay of up to a minute,
renews sign-ins that were not used for long and tries to bring back a sign-in that was
reported as lost. For the last one it first renews with the stored tokens. If the Palladin
server refuses to store them, it revokes them and does not try again with that server for
30 days, because the stored refresh token is used up. Only when the provider refuses them
does it try a sign-in without a page, where the metadata document is in use, and it keeps
the result only for the stored account. After a former Agent lost its access, a member who
may manage both Vaults and access also replaces the state and policy keys. None of this
shows a prompt, and a failure waits for the next unlock. A refresh token is never sent
without access to the answer, and an unknown outcome is repeated at most once.

Password-manager coexistence is guidance, not discovery. No target declares
`management`, reads the installed-extension list, or infers that a built-in or
third-party manager is enabled. The full-page onboarding tab opened on a fresh
installation explains the concrete symptom - duplicate icons and suggestion
prompts - and offers the browser-owned extension settings through an explicit
user gesture. Palladin never disables or uninstalls another product.

Updates never reopen it, and the popup no longer shows a separate guidance
screen; earlier builds' value-free
`palladin.onboarding.password-manager-guidance.v1` marker is no longer read.
The only onboarding state is the value-free extension connect marker written
when the completion screen opens (see [EXTENSION-CONNECT.md](EXTENSION-CONNECT.md)).
No installed software metadata is stored, logged, analysed, or sent to Palladin.

Fresh installation also opens the branded full-page onboarding surface. Its
hero and completion screen reuse the approved logo at the landing's proportions:
112px shield (96px on narrow screens), 32px wordmark (30px narrow), and a 24px
gap. Light uses the web-auth white bloom over its pale radial background;
dark uses the locally bundled monochrome grain with an eased fade. Onboarding
content/control surfaces are opaque and primary remains `#E54645` in both
themes. `src/onboarding/assets/brand-grain.svg` is copied unchanged from the
Palladin landing's project-authored Apache-2.0 decorative source asset.

The onboarding
import action uses the value-free web-panel intent `/vaults?intent=import`;
after login, unlock, and authoritative Member sync, the panel resolves the
server-owned default Vault marker and opens that Vault's existing client-side
Import Wizard. The extension never receives or guesses a Vault ID for this
handoff.

Entering the full-page account step completes the replaced popup-guidance
marker before the user presses Open sign-in. That handler then calls the
browser-owned action popup as its first awaited operation, preserving the
transient user activation required by browser popup APIs; storage work never
precedes that call. Chromium versions where ordinary extensions cannot use
`action.openPopup()` fall back to the same extension-owned popup document in a
new tab; the handoff never redirects sign-in through a remote page. Account
creation lives on the signed-out popup surface next
to the actual sign-in form and opens web registration in a new browser tab; it
is not a competing action in the full-page wizard.

## Build and release boundary

A resumed implementation should produce auditable, reproducible Chromium
artifacts first. Firefox or Safari support should use small reviewed manifest
overlays rather than forks of the security-critical core.

The interaction model is hybrid: inline suggestions are the primary login
affordance, the action popup remains the compact quick-action surface, and a
persistent side panel/sidebar hosts the complete Vault browser. Chromium uses
`side_panel` plus an immediate user-gesture `sidePanel.open`; Firefox uses
`sidebar_action` plus `browser.sidebarAction.open`. Both are small target
adapters over the same React App, worker commands, EN/PL catalogs and theme
tokens. Safari has no equivalent in the current foundation and honestly retains
the popup. Autofill does not depend on any of these surfaces.

The side panel is full height: header, navigation and footer remain stable while
the Vault list or form owns the single scroll region. A value-free lifecycle
event refreshes session/Vault presentation after lock, unlock, logout and
mutations. Active-tab navigation refreshes exact-host matches from the local
encrypted cache without remounting the surface, losing its search/expanded-row
state, or starting a REST synchronization. Background-tab completion is ignored.
No keys or plaintext move into the UI shell.

Vault refreshes are coalesced and freshness-gated. The persistent IndexedDB
cache contains only authenticated Protocol 2 ciphertext envelopes, structural
heads/cursors and the finite Policy 2 access context; it never contains an
opened Vault key, Entry key, MemberSecret, MemberIndex or presentation
plaintext. A complete current-entry head is committed atomically as
`EntryKey + MemberIndex + MemberSecret`, so fill/reveal/copy/TOTP need zero HTTP
requests after unlock, including after an MV3 worker restart. Exact lease
expiry, a wall-clock rollback beyond five minutes, a scope/revision/generation/
key binding mismatch, revocation or decryption failure purges that Vault and
fails closed. An organization policy of `disabled` is the one exception to
durability: a freshly synchronized complete item may exist only in worker
memory while SignalR/REST connectivity is live, and is discarded on transport
loss, lock or worker retirement.

SignalR
`ReceiveVaultSyncInvalidation` is the primary live path while the worker is
unlocked: its strict value-free payload identifies one Vault and monotonic
structural version, and the worker fetches only that Vault's authenticated
detail/delta. Vault IDs are opaque server-owned strings; the receiver does not
impose its own UUID-version restriction (the backend currently issues UUIDv7).
Duplicate and out-of-order hints are coalesced; a removal
tombstone wins over an update at the same mutation version. Unlock and SignalR
reconnect perform a full all-Vault repair. Popup/side-panel mounts, active-tab
changes and page reloads rebuild presentation from encrypted local cache
without forcing backend requests. The existing 15-minute alarm runs only while
unlocked as a repair mechanism for missed events after MV3 suspension or
transport loss; it is not the primary synchronization channel. Local writes
still reconcile immediately.

`ReceiveNotification` is used only as a value-free signal: the worker reads
nothing from its payload except the structural `category`, refreshes the open
Inbox/Logs lists and counts only `actionRequired` arrivals on the toolbar badge.
Outcomes such as the echo of the user's own approval refresh lists but never
raise the badge. The count lives in worker memory, starts from pending grant
requests after unlock, resets when the Inbox tab is opened and clears on lock.
Audit rows carry opaque principal IDs; the popup resolves Agent and member names
from memory-only directories, refreshing a directory once when a visible ID is
unknown and again only after a new audit invalidation.

The web panel and browser extension deliberately keep separate client sessions,
memory-only keys and ciphertext-cache stores. Their common source of truth is
the backend's encrypted Vault state, coordinated by value-free SignalR
invalidations and authenticated REST repair. Neither client transfers an MK,
private key, bearer/refresh token or unlock capability to the other, so unlocking
one surface never implicitly unlocks the other.

An expired freshness window does not imply a full Vault download. The first
request is the encrypted Vault list, used as a change manifest. For a cached
Vault, the worker requires an exact match of its structural projection, applied
Member sequence, organization scope and authoritative metadata revision. An
unchanged Vault then needs no detail, delta or snapshot request. A changed or
new Vault gets its strict detail projection and the combined
`current-entries/sync/delta` stream. `resetRequired` first purges the active
generation, stages one bounded combined snapshot page at a time, catches it up
with a closing delta, then swaps the namespace atomically. A tombstone is
terminal within a generation, so a delayed or duplicated old head cannot
resurrect a removed Entry. A replacement snapshot whose base sequence regresses
below the prior or reset high-water mark is rejected before staging. Profile
ciphertext is capped at 512 MiB and the page
plus cursor transaction aborts without publication when the cap is exceeded.
Unlock and reconnect deliberately force the closing delta even for an unchanged
manifest; a routine freshness check can still stop at the list.
When a synchronized head changes after it was filled, the isolated inline
surface compares its local freshness marker and shows “fill again” without
performing a second automatic fill or waiting for the network on the original
fill path. That marker is memory-only and is cleared on lock.

The Vault list groups repeated entries by normalized website host. Its collapsed
summary shows only the login count; Vault identity belongs to each expanded
account row. Opening a group is the explicit action that decrypts only those Credential usernames for
transient display; the metadata cache remains username-free. This avoids a bulk
decrypt on initial render and keeps accounts distinguishable by username and
Vault.

The inline account row has two explicit targets. Selecting the account fills
the bound login form without submitting it. The separate enter-arrow action
fills and calls `requestSubmit()` on the exact form that owns the username
launcher field. Scripted page focus cannot invoke either secret-bearing action.
The overlay sets its own important-priority system font stack and does not
inherit typography from the visited site. Its surface reuses the web panel's
light/dark notification gradients.

Manual Payment card supports optional `cvv` (3–4 ASCII digits), masked by default and encrypted in MemberSecret. Its Agent policy is always `never`. Explicit card Fill binds to the live HTTPS host/document and maps CVV only to `cc-csc`; it never submits. Old cards without CVV remain readable.

Manual Add entry supports neutral `text`, `multiline`, and `concealed` custom
fields. IDs are stable `custom:<uuid>` values inside canonical MemberSecret;
all extension-created custom-field access is `never` until a later explicit
management action changes policy. No label is interpreted as CVV, PIN, or an
autofill heuristic.

Release work must add, at minimum, locked dependencies, type checking, unit and
integration tests, permission-diff review, artifact hashes, an SBOM, provenance
attestation, and a documented browser-store signing process.

## Shared unlock session components (CVT-583, pre-release)

`background/shared-unlock/api.ts` follows the Identity session contract with typed
responses and generated consumer fixtures. Source requests use the source's own
session; consume/commit run as receiver requests with one-shot proofs. No source
token crosses the peer channel. Requests reject environment changes/cancellation
before and after asynchronous boundaries and never retry a consumed operation.

`shared/crypto/shared-unlock-keys.ts` composes only the published crypto package:
verify Identity's key-context commitment against the authorized operation, unwrap
the private key with the recovered MK and derive/compare its public key against
Identity's independent descriptor. It owns temporary buffers and wipes failures.
This cryptographic boundary does not duplicate backend business invariants.

The SessionManager installer is captured before receiver proofs. It refuses an
account switch and fences local lock/logout, a newer manual/automatic attempt,
route changes and expiry during sealing, storage and publication. A failed
installation removes only its own envelope and leaves any newer session alone.
A concurrent lock preserves a prior own sealed session; logout/environment
revocation prevents its restoration;
the receiver transaction revokes the newly committed receiver lineage separately.
Duplicate installation cannot replace or wipe the successful independent session.

The receiver preserves original unlockedAt and idle/absolute/offline deadlines.
Actual own activity may move idle only within original ceilings; policy changes
and on-close do not remove inherited deadlines. Key reads enforce those deadlines
synchronously when browser alarms are late, including a shorter local idle policy. Worker restart retains no keys and
requires a new authorized operation or manual unlock. Turning sharing OFF must
not alter these own-session limits.

The configured browser coordinator now invokes these components after native
route/account/link selection and adopts verified own receiver authority. Shared
closing/expiry/preference coordination and surfaces remain release gates; there
is no claim of end-to-end platform acceptance.


Manual login/password unlock now prepares its own Identity authority before
publishing keys. The password-derived AuthCredential goes only to Identity,
never to a peer or durable storage. TOTP retains it only for the pending manual
challenge; expiry/cancel/lock/logout erases it. The password source exposes a
synchronous borrowed-proof callback, so inherited MK installation cannot derive
or manufacture this proof. Failed/offline/step-up preparation leaves sharing
unavailable and permits the ordinary own password unlock.

`shared-unlock/source-authority.ts` reads current account preference and authorizes
one fresh RAM generation with current credential/wrapper revisions. OFF can
prepare an own root but remains OFF; there is no preference write or automatic
retry. Reset/timeouts wipe pending proof and reject late success. The own Identity
ceilings use the existing durable-session expiry plus the actual local idle policy;
these are not Vault access leases. Signed per-Vault offline authorization remains
independent. New handoffs, inherited roots and own activity still need the browser
coordinator; no shared key route is exposed by this preparatory hook.


`shared-unlock/chromium-browser.ts` now registers a strict external hello/ready
Port when explicit public build configuration is present. `chromium-route.ts`
binds browser-authored top-frame tab/document/origin to the configured API/Web
pair, rechecks the current frame and permanently retires on navigation or teardown.
Server-setting changes suspend admission and retire pending/live routes before
mutation; completion resumes admission without reviving any old route. The channel
nonce is not a crypto/source generation. There is still no key/account/token
message and no call from this channel to source/receiver session coordinators.
See SHARED-UNLOCK-PLATFORM-EVIDENCE.md for permission justification, exact config,
negative tests and the limited actual-product Chromium probe.

The receiver Identity API now accepts an `onIssued` commit observer. An available
successful response body reaches this observer before cancellation/environment
fencing rejects the result. The coordinator must capture the newly issued lineage
there and use `revokeIssuedSession` if installation fails or was cancelled. That
cleanup uses only the captured receiver refresh token and original API URL, without
bearer/cookies/redirects/retry, and has an independent two-second bound even if the
transport ignores abort. It does not mutate the current local session or emit a
peer/group logout. No observer fires for a failed response or unreadable/lost body;
a consumed commit is never replayed to recover a missing token. These API mechanics
still require the actual receiver transaction and browser coordinator to call them.


`shared-unlock/receiver.ts` now composes the published SDK proof/X-Wing receiver,
Identity consume/commit, key recovery and SessionManager installation. The browser
coordinator must supply account/org/link/preference and exact document/generation
bindings independently of the offered operation. Both signed proofs bind the
operation; the consumed Identity descriptor supplies member-key authority; the
committed transcript must match before installing only the receiver's own tokens.

The installer exposes a monotonic completion fact at its final synchronous route/
local-generation check. A disconnect queued before the install promise resumes
cannot revoke an already completed own session. ACK carries only operation ID
and Web/Extension generations; loss never retries the operation or logs out a
completed receiver. An incomplete available late commit body triggers bounded
own-lineage cleanup on the original Identity. Lost bodies are never replayed.

A synchronous installer AbortSignal cancels pending receiver work on local lock,
logout, manual work or a newer receiver. It wipes recovered temporary keys even
when commit transport is stalled. The receiver also applies the route signal and
30-second attempt deadline. Installation owns its buffers through asynchronous
storage rollback; it does not race cancellation against rollback completion.
Real SDK/SessionManager tests cover these boundaries with mocked Identity and a
synthetic Entry primitive. The pre-release coordinator below now invokes the transactions after account/link
selection. These isolated transaction tests are not full browser E2E proofs.


`shared-unlock/source.ts` now creates an extension-to-Web operation using only
its own SessionManager session and current source authority. A worker-only source
capture borrows existing keys/tokens, reads effective limits synchronously and
invalidates on lock/logout, manual work, a newer receiver or token rotation.
Disposal drops references and stops that operation without changing the own
session. It performs no storage write, activity update or implicit token refresh.

The source compares account/org/link/preference and exact browser document/
generations to independent authority, plus its own root/key revisions. Published
SDK crypto validates participant keys/transcript and the descriptor commitment;
recovered private key must equal the independently held own Member private key.
Outgoing projection includes only protocol fields, including nested context and
descriptor. A final asynchronous browser verification and synchronous send remain
inside the own-session/route/30-second fence. Send failure is not retried.

Source tests use real SDK and SessionManager with mocked Identity/root preparation,
including actual token rotation cancelling an already pending operation. They
recover Member/Vault keys and decrypt a synthetic Entry primitive; they do not
wire browser dispatch or establish inherited-source/link/preference authority.


`shared-unlock/link-store.ts` persists one nonsensitive marker per exact API/Web
origin/extension ID/account in worker-owned local storage. It allocates the link
ID before Identity creation and reuses it after failure/restart. Existing different
IDs and malformed persisted records are unavailable, never new first use. Ordinary
session logout does not erase these markers. Backend response projection writes
only known link fields; structural validation applies to persisted bytes, not to
authenticated first-party response business rules.

The marker retains last observed Identity link state plus at most two pending
closing intents: lock or the stronger logout, and an independent disconnect.
Disconnect cannot replace logout. A separate local disconnect ID survives newer
active server observations; only the exact explicit reconnect receipt may clear
it, provided no newer closing decision invalidated the attempt. A receipt clears only its exact intent ID;
older observations cannot regress a previously accepted revision or clear newer
pending actions. Writes are serialized by the one worker. The caller must cancel
local work before awaiting persistence/network. A failed write remains retained
in worker memory and blocks all normal reads/activation until the exact write
is repaired; stronger closing actions can still be retained during that repair.
Only successful persistence proves survival across worker termination. These records contain no keys, token,
password proof, operation envelope, source generation or deadlines.

`shared-unlock/prepare-link.ts` uses an existing own source session/root, verifies
the browser, fetches the current preference and reads or creates the same Identity
link before activation. Pending closing intent, retained revocation and disappearance
of an already known link prevent automatic activation. Each asynchronous boundary
checks the own session/root, current preference, route and 30-second deadline;
final browser verification also rechecks locally accepted link revision/intents.
It uses the authenticated activate endpoint for fresh root binding; it does not
reconstruct backend authorization rules. Preference refresh changes only the
existing own generation's preference and cannot renew its root or deadlines.

The configured browser coordinator invokes the durable store; Web also has an
origin-wide locked marker store. Closing-intent delivery/reconciliation and
explicit reconnect remain to be wired with shared actions/settings. Tests prove
storage/Identity preparation boundaries using mock Identity and real SessionManager,
not automatic unlock or full browser lifecycle acceptance.


## Browser operation transport (implementation increment)

The established Chromium route now supports strict bounded operation frames:
value-free source offer, receiver X-Wing/proof offer, encrypted handoff, ACK and cancellation.
The outer attempt ID is separate from the ACK payload, which still contains only
operation ID and Web/Extension generations. API, handshake nonce, channel ID and
browser document binding must match the live route. Extra fields and oversized
crypto encodings are rejected at this independent browser-input boundary; this
does not add first-party REST response validation or replace SDK crypto binding.

`browser-transfer.ts` composes the existing source/receiver transactions. The
caller must supply independently selected account/org/link/preference/generation
authority to their factories. Each attempt has a 30-second timer plus wall-clock
checks, retires late factory results, and removes subscriptions on completion or
failure. A receiver waits for its real install/rollback to finish; it does not
race storage work against transport cancellation. Lost or incorrect ACK does not
resend the handoff or undo a completed own session. No token is sent to the peer.

Extension verifies the browser's current top-frame document before dispatching
each frame, serializing dispatch with a bounded queue. Web verifies its own
live document. Navigation, peer loss, malformed/mismatched frames or operation
input without a coordinator retire the channel. The extension exposes a
synchronous onReady registration hook. Both configured product bootstraps now
register the pre-release coordinator described below.

Focused tests compose the runner with real source encryption and real receiver
consume/commit/session installation using mock Identity. Negative cases cover
stale attempts, order, substituted browser bindings, expanded payloads, late
factories, wall-clock expiry, lost ACK and waiting for installer rollback. These
are not actual browser Identity/MK handoff or full supported-platform evidence.
The paired native Chromium probe was rerun at 2026-09-11T04:43:10.380Z: all 11
hello/ready/document/bootstrap checks pass on Chromium 153.0.8010.12/macOS arm64
under the actual Web CSP, without accounts or a cryptographic handoff.


## Automatic browser coordinator — pre-release integration

Configured Chromium/Web bootstraps now register the real account/link coordinator
on each browser-confirmed route. Before any crypto offer, clients exchange a
bounded state record containing status, account ID, a fresh state ID, the own
source generation (or a new receiver generation), and source organization. The
receiver must be locked/signed out and either have no account or the same account.
A different signed-in account is never replaced. Two unlocked clients do not
start a reverse handoff just because an earlier handoff completed.

Extension allocates the scoped profile link ID; Web adopts exactly that ID and
acknowledges successful persistence before an Extension source may prepare it.
The source reads fresh Identity preference/link state and activates the selected
link through its own tokens/root. The resulting epoch/preference agreement is
sent before the crypto offer. Receiver expectations combine that explicit
preparation contract with independently selected account/org/generations, the
local link marker and native browser/document identity; they are not extracted
from the operation or encrypted envelope being verified.

One attempt and one link selection can be pending on a route. Async storage
checks are bounded by the attempt cancellation/deadline. Extension dispatch
serializes current-document verification, with at most four waiting operation
frames plus one in flight; overflow/navigation retires the route. This permits
adjacent link-selection/preparation or ACK/state messages without an unbounded
queue. No keys or tokens are put into coordinator state or browser control frames.

The actual receiver transaction now publishes verified own inherited authority
to a local installation callback before its best-effort ACK. Its own key/session
fence survives peer closure and rejects a later own lock/session replacement.
Adoption retains original root sequence, generation and time ceilings, does not
request a fresh password proof, and cannot overwrite a newer explicit OFF.
Source-authority subscriptions trigger readiness after late manual preparation.
Updates caused by the receiver's own installation are deferred until completion
so the coordinator does not cancel its own successful install.

Web persists only nonsensitive scoped link/revision/closing records, using an
origin-wide Web Lock across documents. Missing Web Locks, corrupt bytes, a
conflicting link, a pending closing intent or a disconnect latch prevent use.
A failed local closing write remains blocked until repaired. The Web Identity
adapter adds read/create/activate link and own-activity contract methods; actually
feeding trusted activity into inherited roots is still pending.

**Release gate:** manual lock/logout delivery and reconciliation, durable expiry
barriers and settings/UI are not connected yet. In particular, the coordinator
must not ship until tests prove that a peer with an old root cannot undo a manual
lock/logout or an expired receiver. Runtime integration and successful synthetic
selection tests do not establish that property. No merge/release acceptance is
claimed. Full browser Identity/Entry E2E and the supported artifact matrix remain
required. The actual paired Chromium probe also observes signed-out state sent
and received by both product coordinators and detects local Port disconnects;
it does not supply an account or perform an Identity/MK handoff.


## Explicit manual closing persistence — pre-release increment

The popup's explicit lock/logout commands now pass a manual reason to
SessionManager. Keys are wiped and in-flight session work is cancelled before
waiting for storage; manual logout also removes published memory tokens before
that wait. The worker records closing against existing links for the current
account/API and configured Web origins, even if the peer is closed or the own
client is already locked. Internal security/expiry lock and cleanup do not emit
this manual action. Failed persistence still leaves local keys erased and
returns a failure; it does not claim a durable closing receipt.

Web logoutAndReload records the existing account's pending logout before reload,
using the same origin-wide marker store as the coordinator. It clears own auth
synchronously. A failed marker write prevents reload, and generic auth-failure
clearClientSession does not create shared logout intent. A throwing secondary
cleanup cannot prevent the own auth wipe or the closing record.

The store never creates a link while closing. Logout remains stronger than lock,
disconnect remains a separate latch, and failed writes retain the existing RAM
admission gate until repaired. Receiver-only markers may lack an observed server
revision; revision zero/null preference is a repair hint, not authority for a
mutation. Restart durability is proven only after a successful write.

**Still required before merge:** deliver these intents through own Identity and
the linked peer, reconcile stale CAS receipts and missed actions, and flush old
closings before preparing a fresh manual source authorization. At this increment
pending actions deliberately keep sharing unavailable, including after a new
manual unlock, until that reconciliation is implemented. No peer lock/logout
has been delivered by this increment. Durable expiry barriers, OFF semantics,
activity, settings/UI and the full browser/Identity/Entry matrix remain open.


## Own closing delivery and active-root reconciliation — pre-release increment

Manual Extension lock/logout now delivers the saved intent through its own
captured Identity session before ordinary local logout revocation. Web captures
only its own token fields, clears auth immediately, and delivers before reload.
Network delivery is bounded to two seconds; timeout/conflict leaves the durable
intent pending. A changed own session/environment cancels delivery, and an old
Web logout no longer reloads over a newer login.

The drain reads fresh own preference and link state, then submits the exact
current CAS to the distinct lock/logout/disconnect endpoint. It acknowledges only
the saved intent ID after a receipt. Newer logout decisions and the separate
disconnect latch survive. A fresh authenticated OFF settles manual propagation
without a lock/logout mutation; disconnect remains independent. Missing links,
revoked-link conflicts and failed writes are not silently reset or relinked.
There is no automatic mutation retry after 409.

Both real manual-source compositions drain pending actions before reading the
preference and authorizing a fresh password-derived root. The existing ten-second
proof deadline and own lifecycle checks cover this work. The resulting root's
server sequence therefore follows the completed closing barrier; an inherited
root never performs this manual preparation.

A committed receipt emits only a value-free browser link-invalidated hint.
Active clients independently fetch their own stored link through their own
Identity session and compare its invalidation/logout barriers with the sequence
of their currently installed root. Logout is stronger than lock. Local key wipe
starts before observing the receipt in storage; it invokes ordinary local cleanup
and does not echo another shared mutation. Late responses lose to own account,
token, root/generation and route changes. A peer hint alone never orders a logout.

Repair runs when the route/source becomes available, on an invalidation hint and
every fifteen seconds while the route lives; duplicates are coalesced with at
most one read per second and a two-second pending request deadline. Route teardown
retires subscriptions/timers and leaves a valid own session intact. Best-effort
hint delivery is awaited within the sender's existing deadline before Web reload.

**Remaining release gates:** this monitor requires an in-memory installed own
root. Already-locked/restarted clients, expired own access tokens and independent
multi-document activity/expiry still need completion and focused proofs. Backend
PR #54 supports logout on a revoked link while preserving disconnect and revoking
old linked refresh lineages; client receipt tests retain the local disconnect.
Own input now updates only its own Identity idle authority and durable checkpoint,
with the original absolute/offline ceilings. Full settings/OFF propagation,
disconnect/reconnect UX, canonical browser fixtures and real Identity/Entry E2E on
the entire supported artifact matrix remain required. Synthetic Identity tests
and the paired Chromium channel probe do not close those gates.


## Local preference pause (implementation increment)

The worker's account/API-scoped preference gate fences source admission, receiver
installation and future manual closing delivery. Pausing synchronously cancels
both pending directions; completed own keys and deadlines remain unchanged. Only
a nonsensitive pause ID and its scope are durable. Failed writes retain RAM denial;
late cancellation after a clear restores the persisted denial where storage works.

Local OFF/disconnect admission rejection leaves the browser route available for
an explicit later resumption with fresh state/attempt IDs. Tests cover paused Web
and Extension receivers, late crypto results and unrelated accounts. The shared
Settings surface now calls this gate through the trusted worker command boundary.
Background account-preference repair is connected below; disconnect/reconnect
and the artifact matrix remain release gates.

## Shared account preference settings

Popup and Side Panel mount the same Settings section. The worker reads/writes
Identity's account preference with own JWT, revision CAS and a ten-second budget.
It issues one RAM-only context nonce for the current own settings session; stale
screens cannot mutate a later account/session. UI receives only the preference,
local pause state and that opaque context, never keys or credentials. Command
shapes are strict at the browser messaging boundary. A trusted extension page and
a server-operation lease are checked before dispatch; a set pauses synchronously
before storage or API waits. Page/content bridge messages cannot use this channel.

SessionManager's settings lease borrows only current own tokens, not MK/private
keys. It supports an already locked session that still has its own JWT in RAM.
Lock/logout, login/unlock, refresh and installation of a new own session retire
old leases; a pending browser receiver does not disable Settings, so OFF can
cancel that receiver before key publication. A restarted worker with only the
sealed session must authenticate/unlock before changing the account preference.

Successful ON and OFF settle only their exact local pending-write marker.
Network/storage/CAS/authentication failure or a late cancelled result retains
denial; there is no automatic mutation retry. Boolean preference changes notify
source selection without changing its authority or deadlines. Settings surfaces
refresh on value-free worker hints, focus and a fifteen-second interval; session
hints invalidate old screen results. PL/EN, keyboard switching, two-host state,
signed-out guidance, CAS/retry and real SessionManager lock/receiver races have
focused tests. Local trust display, disconnect/reconnect, native visual acceptance
and the artifact matrix remain open.

## Background account preference repair

Each verified browser route reads the account preference through its own current
Identity tokens on connection, own lifecycle changes and a fifteen-second repair
interval. Only a successful own settings write sends a strict value-free
`preference-invalidated` hint. The recipient performs its own GET; a peer never
supplies an enabled value, account selector or bearer. Observations do not echo
hints. Pending reads and outgoing verification have a two-second budget; reads
coalesce to one in flight plus one pending refresh, at most one start per second.

Account/API-scoped RAM observations reject older revisions. Observed OFF cancels
source and receiver attempts and fences admission and final key installation.
ON can wake a still-valid source, but cannot renew its root, keys or deadlines or
clear a failed-save pause. Existing own sessions stay intact. Own lock/unlock
clears observations; a rejected own JWT forgets only its transient observation,
so it cannot permanently block a later independently authorized receiver.
Network failure retains known OFF. Fresh Identity consume/commit authority and
the durable local pause/link/expiry barriers remain required for any handoff.

Worker reads use the token-only settings lease even while keys are locked, and
dispose it on every completion or failed initial read. A restarted worker with
no own JWT cannot use a peer hint as authority. Locked/restarted closing repair,
real Identity/MK/Entry E2E and the complete browser artifact matrix remain gates.

## Explicit reconnect storage fence

The local reconnect receipt accepts an own-session fence before and after its
asynchronous write. A failed or cancelled clear restores the exact disconnect
ID while retaining the latest nonsensitive receipt. If restoration also fails,
RAM admission stays denied; later repair writes the denial, never a previously
failed successful clear. A new closing decision still defeats the old receipt.
Only completed storage is evidence of persistence across worker loss.

Focused tests cover cancellation during storage, failure of the clear and its
restoration, restart and repair. The authenticated peer notification/acknowledgement
path is connected below; Extension Settings disconnect/reconnect controls and
rootless/restarted peer repair remain unfinished.

## Explicit reconnect delivery between authenticated peers

The strict private browser vocabulary now has `link-reconnect` and
`link-reconnect-ack`, carrying only opaque account/link IDs and a reconnect
revision. An optional nonsensitive `reconnectRevision` on the existing local
marker records an own successful explicit reconnect that still needs delivery.
Old version-one markers default to no invitation. New disconnect or observed
revocation removes the invitation; failed/cancelled clear never publishes it.

`reconnect-monitor` sends that outbox through the verified browser route on own
lifecycle changes, a local explicit-action notification and fifteen-second
repair. Matching ACK settles only that exact outbox entry. The peer compares
account/link with its independently captured own session and local pairing, then
fetches the link through its own Identity JWT. Only a current non-revoked response,
an invitation newer than its observed revocation, no pending closing, and the
exact captured disconnect ID may clear its latch. A peer observation does not
create another invitation. Late own-session/storage cancellation restores denial.

Work coalesces to one run plus one queued request, at most one start per second,
with a two-second timer and wall-clock deadline for storage, REST and route
verification. Incoming invitation and ACK each occupy at most one RAM slot.
Retries use fresh control nonces, never replay crypto handoffs. Route closure
disposes leases/subscriptions/timers. No key, token, root age or account preference
is copied or changed, and a failed preference-save pause remains intact.

Both production route compositions use their own token-only lifecycle capture;
locked keys with a current own JWT can acknowledge. Tests cover a two-monitor
pair with distinct JWTs, outbox restart/ACK/no echo, old/new disconnect races,
account/link mismatch, no own auth, offline/timeout and cancelled storage. Runtime
composition tests use actual markers and the Web auth store or the worker's own
session boundary with synthetic Identity responses.

**Remaining release gates:** a restarted/tokenless peer cannot use a hint as
Identity authority, so this path waits for its own authentication. Rootless
reconnect/group closing, Extension Settings actions, trust/unlock presentation,
independent multi-document limits and real Identity/MK/Entry E2E on the entire
browser/OS/distributed-artifact matrix remain unfinished. This is not full native
cross-client reconnect acceptance.

## Extension local pairing settings

Product update, 2026-09-15: the owner removed local pairing status and
Disconnect/Reconnect controls from Settings. Both Popup and Side Panel now expose
a compact Shared unlock row with one account toggle and short PL/EN description,
without an accordion. Signed-out state has one neutral message. Settings sections
retain their height inside the scroll container rather than clipping their content.
The operations below remain protocol infrastructure, not settings UI actions.

The separate strict `shared-unlock-link/get|disconnect|reconnect` commands accept
only a worker-issued context ID. The trusted extension-page boundary and server
operation lease precede dispatch. Account, API, Web origin, extension ID and link
come from the own token lease, unique approved API/Web mapping and own marker,
never from UI authority fields. A changed local disconnect rotates the context ID,
so polling cannot retarget a confirmation to a newer decision.

Disconnect starts the durable intent and synchronously wipes own keys before
storage or network completion. A dedicated SessionManager transition captures only
the exact original token pair and post-lock generation; a second lock, refresh,
login or unlock cannot lend a new session to the old action. Own login survives.
Fresh own Identity CAS delivery is independent of account OFF. Offline/failed
storage retains local denial and pending repair; no automatic mutation retry.

Explicit reconnect drains pending closing, performs own GET/CAS and clears only
the displayed exact disconnect ID with lifecycle checks through storage. Success
records the existing peer invitation and locks keys for a later fresh manual root.
The ten-second timer and wall-clock fence also reject late transports and dispose
late post-lock leases. Neither action changes the account preference. UI delivery
failure/unmount does not undo the durable decision or cancel the worker's cleanup.

Tests cover the real worker in both UI hosts, confirmations/cancel/focus/error,
Polish copy, strict page-bridge rejection, own JWT with OFF, offline reconciliation,
newer local disconnect and context rotation, stale sessions, deadlines, CAS and
storage failure. Real SessionManager tests prove immediate key wipe and exact
post-lock lineage. These are synthetic Identity tests. Own authentication is
still required for Settings; rootless/tokenless repair, live trust and remaining
unlock presentation, native visual/Identity/MK/Entry E2E and the full artifact
matrix remain release gates.

## Reconnect after a client restart

A verified `link-reconnect` hint now permits bounded receiver staging even when
that client has no own JWT. The coordinator supplies the local source/receiver
role independently of the frame: only receiver selection may defer a retained
revocation. Sources remain denied. Staging requires the exact scoped stored link,
a known observation, no pending closing, and an invitation newer than any currently
observed revocation. The proposed epoch must not reuse the revoked epoch. Account
mismatch and failed preference-save pause remain hard denials.

The hint does not clear the marker, authorize key publication or renew a root.
The ordinary one-shot consume/crypto-open/commit transaction first obtains the
receiver's own newly issued Identity session. Immediately before publishing keys,
`confirmLocalLink` reads the exact selected link with that own JWT. Its current
active epoch must match the independently selected and committed operation; its
invalidation barrier must precede the own authorization sequence. This catches a
lock/logout/disconnect after commit. Browser revision hints are checked against
that fresh own response. Only then may the exact captured disconnect latch clear.
The existing storage cancellation rollback remains in force, followed by a final
local pending/revocation/epoch read. There is no new reconnect invitation or
account preference write; the existing authenticated monitor later acknowledges
the original invitation.

The extension performs this check inside the install checkpoint, after durable
preparation and before synchronous token/key publication. Web checks after its
expiry checkpoint and before the atomic auth-store install. A failed, timed-out
or cancelled confirmation wipes temporary recovered keys and revokes only the
incomplete new receiver session. A completed own session still survives peer loss.
Normal receivers also recheck local closing immediately before installation.
No existing client token is borrowed or persisted in new metadata.

The staging notice is one route-bound RAM item; duplicates/older same-link hints
do not renew attempts. Its delivery uses the existing monitor's one-start/second
bound. New notice/account or route retirement invalidates pending staging. Own
link confirmation has a two-second timer and wall-clock bound inside the existing
thirty-second receiver attempt. Original unlockedAt, authorization sequence and
idle/absolute/offline/MFA limits remain inherited, never restarted.

Tests cover runtime selection without an own JWT, a real crypto receiver and real
Web store/SessionManager, unpublished keys while own GET waits, own-JWT-only
confirmation, cancellation/revocation cleanup, stale/foreign/pending scope,
newer local closing, current Identity barrier/epoch rejection and storage/timeouts.
Identity responses remain synthetic: full native two-client Identity/MK/Entry E2E
and the complete browser/OS/distributed-artifact matrix remain release gates.
Already-locked/restarted group-closing repair, live trust/unlock presentation and
independent multi-document limits remain separate unfinished requirements.


### Closing repair without a local unlock root

The browser link monitor now also captures an own token-only session while keys
are locked. With a live RAM closing witness it retains the existing own GET-link
comparison. Without that witness it uses `POST /api/account/shared-unlock/session-state`
with the exact own refresh token and locally selected link ID; Identity resolves
that logical session and returns `none`, `lock` or `logout` with nullable link
metadata. Client code does not infer a replacement sequence from durable account
checkpoints or peer frames. This path requires the coordinated Identity API change
in backend PR55.

Replies remain tied to the own account, token pair, generation, document and
route. The existing 2-second timer/wall-clock, 1 start/second coalescing and
15-second repair bound apply. A late reply cannot close a replacement session.
Logout clears an already-locked own login; a lock response does not repeatedly
retire an already-locked generation. Neither action echoes a group mutation.
`none` never unlocks keys or restores source authority. OFF does not erase an
already committed closing barrier.401/network failure invents no peer action;
normal own-session authentication/refresh and pre-key-use repair still need their
full lifecycle acceptance.

Focused tests cover the rootless own POST, already-locked logout, missing bound
link, own token/document changes, cancellation, no own JWT and late timeout.
Production composition tests use the real Web auth store or worker token-lease
boundary; the worker transport test still substitutes SessionManager. They do not
prove real browser restart/MK/Entry behavior. A worker restart can remove access
to its own sealed tokens as well as its keys; without own authentication this
monitor cannot query Identity. The separate newly authenticated receiver and
remaining expired-access/resume/key-use acceptance must retain that boundary.


### Fresh link authority before every receiver installation

Every receiver now performs a bounded fresh link GET using its own newly committed
Identity session before publishing keys, including an ordinary receiver with no
old JWT and no reconnect notice. The response must still match the selected
link/epoch and precede no newer closing barrier relative to the cryptographically
verified own authorization sequence. An explicit reconnect notice is needed only
to clear the exact local disconnect latch; it is not needed to enforce this read.
The local marker is read again after the GET, so a disconnect delivered while
Identity was pending also wins. Existing 2-second and operation deadline fences,
key wipe and cleanup of only the incomplete newly issued session remain in force.

Regression tests fail against the previous normal-receiver path and pass with
this check. Real crypto plus the client's own installation store/SessionManager
prove that a normal receiver keeps keys/tokens unpublished while the own GET is
pending, and rejects a server lock occurring after commit even before the local
invalidation arrives. This is a pre-install freshness check; it does not establish
all later resume/key-use behavior or native browser acceptance.
