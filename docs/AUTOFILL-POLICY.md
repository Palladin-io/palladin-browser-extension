# Automatic user autofill policy

Status: intentional pre-production product decision for CVT-372, confirmed
2026-08-22. This policy is normative for classic user credential autofill.

## Decision

When Palladin is unlocked and the isolated content script detects the first
empty standard login form on an HTTPS page, it may immediately fill one
Credential without requiring focus, a click, or browser user activation. This is
the chosen password-manager UX, not a missing authorization check. Automatic
fill is always fill-only and never submits the form.

The toolbar's explicit **Log in** action can navigate after `no-form`: it uses the
saved Credential URL only after binding the exact HTTPS host, and only within
that browser-authored origin (including port, with no URL userinfo). The final
redirected document is checked again and the entry is re-revealed under the
current session. A missing URL retains the host-root fallback. This navigation
does not apply to automatic fill or grant related hosts automatic authority.

A content-script fill request never renews the session's idle deadline or its
shared-unlock authorization. The same channel includes passive automatic fills,
so it is not evidence of trusted user activity. The native extension surface's
separate trusted activity channel records own input with its original timestamp.
This preserves automatic exact-host autofill without adding a gesture gate.

Inline discovery uses the same credential-form analysis as native live login.
It accepts an unambiguous username/email stage, a current-password stage, or a
combined login stage, bound to one native form or one bounded credential scope.
An unrelated standalone email field is not a login stage. Registration, password
change, ambiguous actions and hidden or readonly controls remain excluded.

Apple's `idmsa.apple.com` sign-in widget is a site-specific exception to the
top-frame rule. Its iframe can show the inline launcher when the top page is
also `idmsa.apple.com` over HTTPS, or for the observed
`https://account.apple.com/sign-in` top page and
`https://idmsa.apple.com/appleauth/auth/authorize/signin` child. The worker
checks the browser-authored top and child URLs before serving the frame. On the
identifier step Palladin may fill only the identifier. After Apple reveals the
password step, the user must explicitly choose a Credential; the password is filled only when the
widget's existing account identifier matches that Credential's username.
Firefox child frames do not mount this launcher: its supported legacy fill
transport authenticates only the top document. Direct top-frame IDMSA sign-in
remains eligible.

The observed `https://tomojdom.pl` login panel has no native form and initially
hides every login action. An exact-origin adapter binds its unique identifier
and current-password controls to the same `#modules > .tmd-area` container.
It fills only the identifier at first. A successful automatic identifier fill
may continue once into the visible empty password field for that same Credential.
The memory-only continuation binds the Entry/Vault, username value and node,
source Document, URL and panel; lock, a manual selection, changed bindings or a
non-exact suggestion cancels it. It never ranks a different account for the
password step. A pre-existing identifier without that receipt still requires an
explicit choice. Popup Fill uses the same target validation. Automatic fill never
clicks a login, email-code or saved-key action. Other origins do not receive this
exception. LiveKid uses an exact-origin structural fallback when the generic
scope detector cannot identify its non-native login action from localized text.
Every inline target retains its source Document; adopting its container or
controls into another Document invalidates it even when the origin is unchanged.

Open shadow roots attached after startup are discovered through bounded probes of
previously observed eligible hosts (at most 256 native property checks per 250 ms).
Idle probes do not traverse the document or read layout. A newly found root schedules
the normal throttled scan; closed roots stay inaccessible. Host references are weak,
and stopping the controller cancels its probes and clears the candidate list.

Requiring a blanket user gesture before every automatic exact-host fill changes
the product behavior and must not be introduced as a security fix without a new
explicit product decision.

## Canonical first-match algorithm

Candidates must be Credentials with a username and a stored domain that exactly
matches the normalized active HTTPS host. Related entries are excluded.
An Entry of a type this version does not know is listed as unsupported and is never a
candidate here or in any other fill, capture, sharing or Agent flow, whatever its index says.
An MCP server is never a candidate either, also on a page of its own host: its host is kept
apart from the site of login Entries (`EntryMetadata.host`), so no matching rule can see it.

1. If this tab successfully filled an exact-host Credential, preserve that
   selection through later same-host login and OTP stages. If it is missing,
   automatic fill stops rather than switching accounts.
2. Otherwise use the exact-host Credential that the user used last in any of their
   browsers, also before the last lock or restart; absent one, use Entry name ascending.
3. Fill the first exact-host candidate into the first detected empty standard
   login form once for the current URL. Tomojdom may complete that same bound
   operation with the one-use password continuation described above.

For an authenticator stage, one separate automatic TOTP delivery is permitted at
that URL in the current content document, including when a login stage is replaced
at the same URL. A successful exact-host selection is remembered separately for
each tab and takes precedence on subsequent same-host stages; if that Entry is no
longer available, automatic TOTP does not select a different one. Tab continuity is
cleared on lock, tab close or navigation to a different host. A full reload creates a
new content-document controller; a URL or session change permits another automatic
attempt. Explicit choice in the closed surface remains available for retry. A
visible account identifier that differs from the selected Credential vetoes the code.

## Related-host stage continuation

Product-owner decision of 2026-11-22. Many sign-ins split the identifier,
password and authenticator code into separate forms or pages on one host. When
that host is only a related match for the saved Credential, the user explicitly
chooses the Entry once in the closed surface. A successful explicit choice is then
remembered for that tab and that exact live host in the same service-worker
memory as exact-host tab continuity. Later password-only and TOTP stages on the
same host and tab may fill that one Entry automatically, fill-only and without
overwriting values. The worker accepts an automatic related request only when the
requested Entry equals the tab selection; the content script cannot choose it.
Another host, another tab, another Entry, lock, tab close or navigation to a
different host requires a new explicit choice. A related selection counts as a use of
that Entry, so it is suggested first next time, but it never authorizes the first
automatic fill of a host.
The final DOM write remains bound to the exact live host.

TOTP detection accepts one-time-code autocomplete or authenticator/MFA labels,
including coherent six- or eight-digit groups and open shadow roots. Explicit SMS,
email delivery, recovery, backup and payment codes are excluded. Ambiguous known
targets require an explicit choice. Codes are generated in the worker just before
delivery, carry an expiration, and are checked again between isolated-world writes.
The seed never leaves the worker. A canonical Credential TOTP takes precedence over
custom TOTP fields; without one, multiple custom TOTP fields block autofill. Automatic OTP never replaces a nonempty value. An explicit closed-surface choice
may replace existing OTP values only while the pre-request value and target binding
remain unchanged. OTP fill never submits or automatically refreshes a filled code.
Closed shadow roots are inaccessible. These guarantees are covered by synthetic
fixtures and are not a claim of acceptance on a live service.

## Last used account

Product-owner decision of 2026-12-20: the account used last on a site is filled first
and listed first, also after a lock or browser restart. A use is a successful fill by
the user (page menu, popup, automatic or one-click) or a submitted login that was not
rejected and equals a saved Credential, also when it was typed by hand or the site is
muted for save offers. Agent fills do
not count. The same order applies to related suggestions and to the popup entries for
the current site; it never adds a candidate or relaxes a gate below.

The order is one encrypted document (`docs/entry-usage.md` in `palladin-crypto`) with
Vault ID, Entry ID and time of the last use for at most 500 Entries. Its key is derived
from the Member private key, so it can be read only while unlocked. The same sealed
document is the only copy in `chrome.storage.local` (`palladin.entry-usage.v1`) and on
the server (`/api/account/entry-usage`). Never store or send any part of it in plaintext.

The worker downloads the document on unlock and with the 15-minute sync, merges it with
its own copy (the latest use of each Entry wins) and uploads the result only when it
differs. A conflicting write is merged and retried. A sign-in itself never causes an
upload, because the server would learn its time. A browser without a local copy waits up
to 2 seconds for the first download before it suggests an account. Offline, the local
copy is used. The server can withhold or return an old document; that can only change
the order of suggestions. A document from a newer client version is never overwritten.

The order is dropped from memory on lock. "Remove account from this browser" deletes the
local copy; other browsers keep theirs. Tab and host bindings remain memory-only. The
document is not shared with Agents.

During an active federated sign-in flow, a provider account that the user
explicitly chose from a remembered sign-in method ranks before step 1 on the
provider's own sign-in page in that tab or its popup. It promotes exactly one
exact-host candidate with the same username; it never adds a host, overwrites a
value or submits. See [FEDERATED-SIGNIN.md](FEDERATED-SIGNIN.md).

Passkey Entries never take part in automatic fill, capture, TOTP, one-click
sign-in or Agent Inject, and never write a page field. The popup list may place
one first on an HTTPS page whose host is its rpId or a subdomain of it; this is
display only and releases nothing.

Passkeys answer `navigator.credentials.create/get` intercepted by the main-world
script in a top-level HTTPS document (no `webAuthenticationProxy`, no injected
`<script>`). The worker takes the origin from the browser-authenticated sender
and accepts an rpId only when it is that host or a registrable parent, never a
public suffix; it builds the client data itself. HTTP pages, frames, other hosts
and private windows (registration) get the browser's own WebAuthn. A signature
requires a click on an extension-owned passkey surface - the closed-surface
sign-in window or, for a pending conditional request, a passkey row in the field
suggestions; an unlocked Vault plus that click is the user verification (UV).
Registration is answered only after the passkey Entry is stored through the
capture-only review frame; a failed save leaves the site without a credential.
"Use another device", closing the window, no matching passkey, a security-key or
hybrid hint and the `prf` or `largeBlob` extensions hand the call to the browser.
An unanswered request fails after its timeout, and a newer call from the same
document replaces a pending one; neither opens the browser's own prompt.

## Non-negotiable gates

- top-frame origin and browser-authored sender identity; only Apple's
  same-origin `idmsa.apple.com` child frame or the exact observed
  `account.apple.com/sign-in` → `idmsa.apple.com/appleauth/auth/authorize/signin`
  pair may host the inline launcher;
- HTTPS and exact normalized stored host;
- active tab and page-load/browser document binding, rechecked before decrypt
  and DOM write;
- an isolated-world target identity that binds the worker round-trip to the
  exact present username/password controls and owning scope discovered before decryption;
- Credential type, username, and stored domain present;
- rendered, non-zero-area, usable controls in the same detected credential scope;
- every present login control is still empty when the automatic suggestion response
  returns;
- one automatic fill per current URL/form lifecycle;
- `submit: false` for every automatic fill;
- no password, TOTP, notes, or custom-field values in suggestion responses,
  logs, analytics, or persistent storage.

A same-registrable-domain sibling is only a labelled related-site candidate. It
always requires a closed-surface, per-Entry choice, and the final write is rebound
to the exact live host. That choice may continue only through later stages in the
same tab and host, as described above. Cards, neutral custom fields,
form submission, capture, save, and update also remain explicit actions.

## Explicit manual choice

A click on a particular Entry in the closed inline surface sends a typed `manual`
intent through the authenticated worker/document channel. It may replace another
account already present in the bound controls. `automatic` intent never overwrites
existing values, never selects a related-host Entry and never submits. Missing
inline intent is rejected; legacy worker fill messages do not gain replacement rights.

Matching values are preserved without replaying input events. After each DOM write,
control ownership and both completed and not-yet-written values are rechecked.
Explicit “Fill and log in” consumes a one-use isolated-world receipt from that
approved fill, waits one task for framework state, then rechecks URL, scope, control
identity and approved values before submit. Each request has a one-use local
operation identity and a value snapshot captured before contacting the worker.
A new manual choice, session lock or widget removal invalidates earlier deliveries
and pending submits; a passive retry cannot replace an outstanding manual choice. The receipt is memory-only and expires
after five seconds. A formless scope requires exactly one enabled native credential
button; arbitrary page DIV actions are not clicked. Submission is not proof of
successful authentication.

### Native manual action

Explicit “Fill and log in” clicks one enabled, visible native action owned by the
same detected credential scope. A native form uses its unique submit control;
otherwise a unique native login/Continue/Next button is required. Ambiguous,
hidden, disabled, foreign-form and arbitrary DIV actions are rejected. The manual
adapter does not call bare `requestSubmit()`: that skips click handlers and can
accidentally use a form's default GET behavior.

During that synchronous click, a one-operation listener at the scope root runs
after existing framework submit handlers. It cancels normally propagating default
GET serialization, including omitted/invalid methods and a submitter's
`formmethod` override, without stopping framework click or submit handlers. POST
and native validation are preserved. The result means that the native action was
dispatched, not that authentication succeeded. This is not a sandbox against
scripts on the approved origin, which already observe the filled DOM values.
A page handler that stops propagation can bypass this extra default-GET guard;
it is not a universal guarantee against the page initiating a request.

## Explicit agent choice after automatic user fill

An authorized agent may choose a different Entry after passive user autofill has
already populated the initial login stage. This does not enable automatic
replacement. The isolated script records a one-use, memory-only receipt only
when an authenticated worker automatic operation fills previously empty controls.
The receipt binds the exact controls, credential scope, document, URL, current
values and a private worker-issued unlocked-session marker. It expires after
60 seconds. No Entry A value, hash or length is included in agent messages.

Only the initial deferred agent stage can receive the current marker over the
private worker-to-isolated channel. Public/native requests and inline callers
cannot supply it. A locked or restarted worker has no marker; a fresh unlock
creates a different one. Missing or differing markers reject replacement while
ordinary empty-field agent fill remains available independently of user unlock.
Carried identity, readonly/disabled controls and later stages never gain this
permission. Existing origin, document, grant delivery and two-phase submit checks
remain unchanged.

The receipt is consumed before any agent write, also when the requested values
already match. Manual choice, input/change events, session clearing, controller
stop, target removal, navigation or expiry revoke it. A changed current tuple or
scope fails closed; cancellation or failed fill cannot restore the receipt.
This checks the current tuple and observed edit events. It cannot prove that an
origin script never silently changed and restored a value without an event;
scripts on the accepted origin already have access to the filled DOM.

Regression evidence uses the observed AWS identifier structure with synthetic
identities and framework behavior. Chromium replays actual worker automatic fill
followed by a synthetic authorized agent choice, plus changed-session and user-edit
negatives. That is separate from real-site acceptance.

## One-click sign-in

Product-owner decision of 2026-11-25. A closed-surface toast may offer a matching
Credential on any top-frame HTTPS page that shows evidence of being signed out: a
recognized login step, or a visible sign-in control with no sign-out control in the
DOM. A sign-in link folded into a collapsed account menu also counts when every such
link leads to one destination and no sign-out control exists. A sign-out control also counts
by its `title`, and a sign-in control inside `data-palladin-ignore="true"` is never
evidence: there it signs in to another service, not to this site. A visible link to the
site's known login address is evidence too (see "Login addresses"). Registration URLs and ambiguity produce no toast. Its countdown only hides it.

One trusted, unobstructed "Sign in" click authorizes one memory-only run in the
worker. The run is bound to tab, Entry, unlocked session and 60 seconds, with at most
eight steps and each stage granted once, so a rejected password is never resubmitted.
Before any value is requested it may move once to another HTTPS host in the same
registrable domain (public suffix list, including private suffixes); afterwards the
host is fixed. Another site, a second move, lock, Stop, tab close or worker restart
ends it. The run grants stages only: every value still passes the ordinary fill gates,
as an explicit exact or related choice of that Entry.

Within a run Palladin may submit identifier, password and authenticator-code stages.
It clicks the single unambiguous action of the bound scope, never a provider, recovery,
registration or code-request action, and never a form whose destination is another
site. CAPTCHA, SMS or email codes, extra required fields and ambiguity are handed to
the user. The absence of a further stage is not reported as a successful login.
Passive automatic fill is unchanged and never submits.

"Never on this site" in the toast menu stores only that host name in extension-local
storage. Settings list these ignored sites, remove them with a short undo, and can
turn the toast off everywhere. Neither setting is sent to the server or analytics.



Filling a password into a page intentionally releases that value to the exact
stored origin, just as manual typing or another password manager would. Scripts
running on that accepted origin can observe values present in its DOM. Palladin
reduces phishing and confused-deputy risk by choosing the Entry itself and
enforcing the exact host/document gates; it does not claim that a saved origin's
own page scripts are unable to observe a password filled into that page.

Page content cannot name a Vault/Entry, broaden the domain, opt a related host
into automatic fill without the user's explicit choice in that tab, trigger form submission, or bypass the worker and isolated-
world gates. Those are security boundaries. The absence of a focus/click
requirement for the canonical first exact-host fill is the documented UX choice.

### Login addresses

Product-owner decision of 2026-12-29. Palladin remembers where a site's login form lives,
so a one-click sign-in works from any page of the site and in any language. An address is
`https://` host and path only. Userinfo, port, query, fragment, percent-encoding, IP and
local hosts, paths over 200 characters, segments that look one-time and sign-out or
registration paths are refused.

Lookup order: the user's own address, then the shared catalog, then clicking the page's
sign-in control.

- **Own addresses** are part of the encrypted usage document described in "Last used
  account": at most 150, one per Entry host, in this browser and on the server only as
  ciphertext. One is learned only after a recognized login form was submitted for a saved
  Credential and, within 5 minutes, a page of the same registrable domain without a login form
  proved the sign-in. The proof is a sign-out control or, after a password was sent, a page that
  stays for 5 seconds without a login, password, code or CAPTCHA step, an error message, a sign-in
  control or a link back to the login form. That page must have loaded with a known 2xx status.
  Many sites build the menu with their sign-out control only when it is opened.
  A form opened by a click on the same page, a route in the fragment and a
  password-only page are not learned. A failed address stays in the document marked as failed,
  so that another browser does not bring it back.
- **The shared catalog** (`GET /api/login-addresses/catalog`) is always downloaded whole, at
  most once a day while unlocked, so the server does not learn which site is visited. It is
  public data and stored in plaintext (`palladin.login-catalog.v1`). Its items come from other
  users: each is validated again, and an invalid one is skipped.

An address is a hint, never an authority:

- Knowing an address is not evidence of being signed out. A visible link on the page whose
  destination equals it is, whatever its text or icon; a sign-out control still wins.
- The worker chooses and opens the address. The page cannot supply or read one. The content
  script only sends the visible links of the page and learns which of them matches.
- Only a run started by a trusted "Sign in" click may navigate, at most once and only before any
  other action of that run. A failed address is never followed by a second navigation.
- **A catalog address is used only when its host equals the Entry host exactly**, for navigation
  and as evidence. A visible link on the page does not extend this: whoever poisons the catalog
  could also post that link and so send a password to a sibling subdomain. An own address may use
  any host of the same registrable domain.
- Every run, host-move and fill gate above stays unchanged after the navigation.

An address fails when it answers 404 or 410, or loads without a recognized login form while the
page does not look signed in. It is then no longer used, and the run continues by clicking the
sign-in control of the page it reached; without one it hands over to the user. No network, another
HTTP error, a CAPTCHA, a rejected password and Stop are never failures. A redirect to a page without
any sign-in evidence is not one either, because the user may be signed in. A browser that does not
expose the HTTP status reports no failure.

An own address on another host than the Entry host is never reported, because no other user could use it.
What is sent to the shared catalog, and when, is defined in [TELEMETRY.md](TELEMETRY.md). Muted
sites, a turned-off toast and private windows teach and send nothing.

## Implementation anchors

- `src/content/isolated/inline-autofill.ts` owns one-shot form discovery, empty-
  value protection, per-form target identities, first exact selection, and
  fill-only behavior.
- `src/content/isolated/fill.ts` revalidates that exact control pair immediately
  before each inline DOM write.
- `src/background/vault/inline-runtime.ts` owns exact-before-related ordering,
  last-used ordering and the per-tab stage continuation, including authorization
  of a related continuation.
- `src/background/vault/entry-usage.ts` owns the encrypted order of used Entries, the user's own login
  addresses and their merging. Fields it does not know are kept.
- `src/background/signin/login-addresses.ts` decides which login address may be used and learns new ones;
  `login-address-catalog.ts` and `login-address-reports.ts` own the shared catalog and the votes.
- `src/background/vault/entry-metadata.ts` provides deterministic name ordering.
- `src/background/vault/commands.ts` repeats HTTPS, host, tab/document, type, and
  pre-decrypt/pre-write gates.

Tests must continue to cover automatic fill without focus/user activation,
last-used promotion across a lock, existing-value protection, no repeat fill,
related-host exclusion without an explicit tab choice, related continuation only
in the same tab and host, and no automatic submit.

## Bank accounts

A Bank Account Entry has no website, so no page can match it. A field whose name or
label says IBAN offers the saved accounts by name and shortened number. This happens
only in a top-level HTTPS document. An account is filled only after an explicit choice
in the closed inline surface or with Fill in the popup:

- the worker accepts only the `manual` intent, only a Bank Account Entry and only the
  current exact live host; it never records a preference for the site;
- the write is bound to the one field the choice was made at, or, from the popup, to
  the only empty IBAN field;
- a field that already has a value is never overwritten and the form is never submitted;
- child frames and HTTP pages get no list, and a fill for them is refused.

A Bank Account Entry cannot be granted to an Agent on its own and is not part of Agent
discovery. A FULL grant carries the Vault key, so it covers a Bank Account Entry like
every other Entry in that Vault.

## Card verification codes

The explicit extension-owned card Fill action may include optional CVV/CVC from encrypted MemberSecret. Only the standard `cc-csc` autocomplete token selects its target. The same top-frame HTTPS, current document and exact live-host checks apply; card fills never submit. Labels and neutral custom fields do not authorize CVV filling.

### Custom login containers

User login discovery delegates through the existing site adapters, scoped form analysis, then a bounded generic username/password detector. A detector that rejects an applicable scope stops the chain. The fallback supports open shadow roots and assigned slots, requires an identified username, and rejects ambiguous pairs, registration hints, mismatched autocomplete sections, unresolved native owners and controls across dialog/section boundaries. It never pairs controls using the entire page.

Popup filling uses the same bound target for form-less controls. Automatic filling preserves existing values; explicit manual filling retains the existing account-switching contract. Targets are revalidated before each write, input/change events cross open component boundaries, and discovery does not authorize submission or Agent execution.

## Management surfaces that decline autofill

`data-palladin-ignore="true"` on a field or any composed ancestor opts that subtree
out of shared credential discovery/filling. It is a deny-only presentation hint,
never authority to fill another field or bypass origin/grant checks. The Web panel
marks its unlocked shell; login and unlock stay outside it. Inline discovery observes
marker changes and removes stale launchers. Open shadow roots retain the ancestor
boundary, and a previously resolved target is rejected after opt-out.

The contract regression is synthetic (ordinary login structure plus explicit marker),
not a full captured production form. On2026-10-25 the local Web panel was observed
with text Login and masked-text Password fields, no owning form, and one injected
launcher beside Login. Values were not collected. Installed-extension acceptance
requires reloading the updated build and the affected page.

The reduced management specimen under
`tests/fixtures/forms/palladin-management-2026-10-25/` preserves the observed
formless text/masked-text pair, relevant masking CSS and input hints. Its
provenance distinguishes source reconstruction, synthetic marker transitions
and the unknown installed build. User generated-value fill is rejected while
marked; the Agent live adapter offers no login plan. The current detector also
rejects the unmarked masked-text pair, so launcher teardown/rediscovery remains
covered by the separate native-login contract fixture rather than inventing
a password input in the management specimen.
