# Credential capture (CVT-373)

Implementation and browser acceptance are under final review. Shared-package
release 0.6.0 is published; this feature is not yet marked delivered.

## Product contract

The isolated content script captures submitted login, registration and password
change forms on HTTPS in the top frame. No main-world bridge message carries
captured credentials. The generated-password flow remains separate.

A top-right closed-shadow notice contains the site and Review/Dismiss controls.
Review expands that same notification into a capture-only extension-origin iframe,
reusing the Entry editor for review and explicit Save login/Update password.
A successful save collapses it to a safe acknowledgement. Clicking the Entry
thumbnail explicitly opens the pending draft in the native popup before saving,
or the saved Entry detail afterward. Unlock remains native; it is never embedded.

The review uses worker-authoritative exact-host targets: one match is preselected,
multiple matches require a choice, and creation is offered only when there is no
eligible existing match. All writable Vaults remain choices for creation. The
toolbar popup retains the native editor and existing SettingsSection/Button controls.

An identical nonempty username and password suppress a login proposal, including
when the saved Credential belongs to another host of the same registrable domain
(Public Suffix List, including private suffixes). This covers regional sign-in
hosts even when a stale exact-host copy also exists. Equality is byte-exact; no
case folding or password trimming is applied. This comparison only suppresses
the prompt: related hosts never become update targets, and saves remain bound to
the exact host. Registration and password-change comparisons remain exact-host.
The capture currently has no binding to the Entry selected during autofill, so
the equality check considers eligible saved Credentials within that domain.

An ambiguous registration may supply two identity alternatives: email and
nickname. The capture review asks which field is the login, with neither
preselected and no Save/Update target before the choice. The alternatives stay
in the existing bounded worker-memory capture; the surface receives only the
selected field name, never the alternative values. Choosing a field resolves
fresh write targets but does not save. Changing that choice invalidates the
previous target handles. Saving remains a separate explicit action, with the
same document, origin, profile, session and expiry checks. Locked prompts expose
neither alternatives nor a selection. Both choices have English and Polish copy.

The regional regression uses synthetic credentials and origins; it does not
establish live AWS acceptance. A manual acceptance check must observe a fresh
user-controlled submission, no Save/Update proposal after the outcome settles,
and no Entry revision change. A CLI login alone is insufficient: Agent-managed
controls are deliberately excluded from user credential capture. Do not inspect
field values, storage or request bodies for this check. The
"Login saved" acknowledgement after an intentional save is not an update prompt.

The capture review shows editable name, username, masked password and URL.
The automatic-update checkbox sits immediately below URL for an existing Entry.
Notes and custom fields are collapsed initially. Edits are encrypted through the
canonical Credential writer, retaining the existing built-in TOTP and fields not
editable by this client. Entry and site icons use the trusted public-asset
pipeline. A failed save keeps edits and rebinds refreshed opaque target handles;
a successful save clears the plaintext draft and retains a safe acknowledgement.
The native transport accepts neither tab/document bindings nor Vault/Entry
coordinates from the popup: it resolves the active browser-registered document
and reuses the existing source, session, origin and expiry checks.

The checkbox is off by default. An Update click can authorize later automatic
password changes for the same Entry. Automation requires one exact account,
a recognized positive success message, the matching previous password and the
stored Entry revision/origin binding. Other cases still require a user click.
Another client editing or repurposing the Entry invalidates the stored revision
binding; this prevents the opt-in silently carrying over to another account.

## Trust and lifetime

- Submit observation requires a recent trusted form interaction. DOM outcome
  signals are heuristics, not authenticated proof that a third-party server
  accepted a password. Visible errors suppress a proposal. A form disappearing
  or a same-origin navigation without a password form permits a manual proposal,
  not automatic mutation without a positive success signal.
- A complete credential observation can cross to the next browser-issued top-frame document on the
  same origin, bounded by the original three-minute lifetime. Other origins,
  tab close, lock/logout, dismissal and expiry discard the pending credentials.
- A trusted email/username-only submit can begin a multi-step login/registration.
  Its identifier stays only in worker memory for the same tab, exact HTTPS origin
  and authenticated Palladin profile/session. Same-origin email verification and
  password documents may follow within the original three-minute deadline.
  OTP-only/unannotated forms do not supply an identifier. The password step
  consumes that binding; it never renews its deadline. An explicit account on the
  current password form takes precedence. Lock, tab close, rejection, origin
  change and expiry clear it; no identifier is returned to the page or persisted.
- A refused password is discarded, but its account stays as the identifier for a
  retry on the same tab and origin, within the original deadline. An error that
  was already visible when the retry was submitted is not evidence against it;
  a new, changed or repeated error is.
- A login page may ask only for the password of a remembered account. Without a
  known identifier the capture can only offer an explicit update of an existing
  exact-host Entry, never a new Entry or an automatic update. It is suppressed
  when an eligible Entry on the same registrable domain already has that password.
- SPA forms may reuse their form element for personal details after the password
  step. Disappearance of the submitted password controls, with no visible password
  form or error, permits only a manual proposal. Weak references avoid retaining
  detached password controls; toggling password visibility is not a success signal.
- Pending values live only in worker memory and travel directly from the isolated
  content script. The toast receives target metadata, never passwords.
- Only metadata for muted sites and explicit account opt-ins persists in
  `palladin.capture-preferences.v1`. The store explicitly serializes opaque Entry
  and Vault IDs, revision and origin; no username, password, display label or key.
  Profiles are partitioned by authenticated API origin and account ID.
- Initial notices and Review use a split Dismiss control. The arrow reveals the
  persistent site-mute action; ordinary Dismiss never changes this preference.
  Login, card/key, remembered sign-in method and passive TOTP suggestions share
  the same registrable-domain preference. The worker derives domain/profile from
  the authorized pending capture; UI messages carry only its opaque identifier.
  Saved confirmations retain Done only. Settings can re-enable suggestions.
- The initial notice requires a trusted closed-surface action. Embedded review
  uses private capability handoff, browser-authenticated Ports and repeated
  source/candidate/session/target authorization before mutation. Top-layer
  containment, ancestry/style checks and interference rejection mitigate page
  overlays; they do not attest visibility at the exact click. This is the
  explicit capture-only residual-risk exception in `AGENTS.md`, not permission
  to expose general Vault, unlock, approval or reveal APIs in an iframe.
- Firefox 140–152 binds capture to a browser-authenticated live content Port and
  its worker-issued route identity when `sender.documentId` is unavailable.
  Disconnect/navigation revokes that route; a message-supplied ID cannot replace
  browser identity. Newer browsers retain their browser-document binding.

## Canonical writes

The writer uses fresh encrypted Vault/Entry state and optimistic `baseRevision`.
Update changes only password; it preserves every other field, Agent visibility
policy and delivery policy. No vault move is performed. Writable-vault presentation uses
the VaultManage claim; the backend remains the authorization authority.

FULL uses the current versioned Vault key, with no per-entry envelope fan-out.
GRANULAR envelopes and dependent complete ScriptExecution packages are submitted
in the same canonical Entry mutation. Scope/material failures stop before the
write, and the final session/document authorization is repeated immediately
before the API request.

The successful mutation response acknowledges Save/Update immediately. The
best-effort metadata refresh continues separately; slow cache repair cannot
delay the success result, account opt-in persistence or wiping the write's owned
keys. A failed refresh never turns a confirmed mutation into a retryable write.

CVT-573 adds the Credential policy and grant builder to `@palladin/crypto` 0.6.0.
The manifest and lockfile pin the published registry release exactly. Clean
installs no longer depend on a local npm tarball or a feature-branch package.

Entry key-wrapper revision is independent of MemberSecret revision. A password
update creates a new Entry key version whose initial wrapper revision is 1;
sync still checks key version, generation, scope and authenticated envelopes.
Current Credential creation uses the additive shared discovery projection with
Get/Exec/Inject capabilities, matching the web producer.

The worker stages submissions before asynchronous session checks, so a fast
classic navigation cannot lose the pending capture or resurrect it after lock.
Live URL verification addresses the browser-issued document through the existing
isolated-world URL channel: `tabs.get().url` can be redacted under the current
manifest. No new permission is required. Only one same-origin successor document
is allowed within the original lifetime.

## Browser acceptance evidence

The strong-password inline flow and explicit Entry persistence are
documented in [GENERATOR-HISTORY.md](GENERATOR-HISTORY.md). Their dependency
release and browser acceptance gates are separate from the capture evidence below.

`npm run test:browser:capture` builds production Chromium into a disposable
profile and exercises real trusted mouse/keyboard input, the native action popup,
closed-shadow toast and real shared crypto. HTTPS test pages and a synthetic
in-memory provider isolate this from real accounts. The provider is not proof of
the deployed backend's authorization or database transaction implementation.

Passed: SPA/classic login, registration and password change; Personal default,
explicit Team selection; failed/identical-login suppression; default-off account
opt-in, later automatic update, disable in Settings; site mute/unmute and dismiss;
locked classic submission followed by native popup unlock and Save; existing
generator fill and explicit save. Review expansion makes no mutation. Ambiguous
exact-host accounts require an explicit Entry/Vault choice and cannot default to
creation; the selected Entry alone is updated. The historical 2026-11-05
native-review run made 26 encrypted writes. The 2026-11-06 adapted native-editor
suite also passed 26 encrypted writes by opening the actual toolbar popup
explicitly; it no longer treats page Review as a native-popup action. HTTP, cross-origin iframe and
script-dispatched submits produce no capture; a page overlay cannot click through
the toast, and leaving/returning to an origin cannot resurrect pending values.
The storage check reads Chrome local/session storage and every IndexedDB store,
and finds none of the test passwords or tested Vault-key representations.

With synthetic active FULL and GRANULAR context, a rejected update preserves the
old Entry, explicit retry sends the next Entry plus one GRANULAR envelope and a
complete dependent ScriptExecution package. A
recipient-side decrypt verifies only the approved password, Inject method and
remaining-use binding. The Script package is independently opened with the Agent
key and trusted Vault signer and contains only its exact approved username and
password references at the new Entry revision. FULL receives no per-Entry fan-out.
Separately, 26 backend Entry/Script replacement integration tests passed against
isolated PostgreSQL on unchanged backend source. The broader 46-test selection
had one failure in concurrent grant consumption, not in the Entry transaction
tests; that broader suite is not reported as green. A preceding browser run timed
out on the first success toast while the full web unit suite was running; the
same assertions passed on the subsequent complete run. Keep this timing case
visible until the harness/runtime wait is understood.

Two deterministic create/update regressions subsequently reproduced a concrete
acknowledgement delay: a pending metadata refresh blocked an already successful
mutation result and key cleanup. The writer now starts that refresh without
awaiting it; both regressions passed after failing against the prior behavior.
The full extension tests and three build targets passed, followed by all 20
browser writes. This proves the stalled-refresh case is fixed, not that it was
the cause of either historical browser timeout.

A later run timed out on the next automatic update after a successful manual
update. Browser assertions now require both visibly checked consent and its
persisted exact Entry/revision/origin binding before proceeding. An explicit
checkbox aria-label prevents the decorative checkmark from changing its AX name.
The latest full 20-write run with crypto `1583104` passed alongside the web suite;
that alone is not proof of the original intermittent cause being eliminated.

The current Chromium inline matrix separately exercises same-notification
review/save, capture draft and saved-Entry navigation, and card/key/federated
flows; the TOTP and generator harnesses cover their own inline actions.
Actual Firefox 140 and 155 passed synthetic installed login capture, inline
review and save. This is bounded synthetic evidence, not real-site, store or
distribution acceptance. Safari follow-up acceptance was cancelled by the user;
the completed modal fallback has Chromium simulation evidence only (see
[BROWSER-COMPATIBILITY.md](BROWSER-COMPATIBILITY.md)).

## Acceptance remaining

- Complete the requested cloud Codex review loop for each scoped client repository.
- Keep the registry-pinned builds/tests and browser acceptance green on the final
  reviewed heads. Shared crypto 0.6.0 is published through signed-tag provenance;
  the older generic APIs retain their existing behavior.

## Multi-step regression (2026-09-07)

A Coinbase signup report exposed missing email-first capture. The earlier browser
fixtures placed username and password on one form and did not prove multi-step
support. New tests first failed on identifier admission, identifier/password
joining and invalidated identity reuse. A second red test reproduced advancing
to personal details while retaining the same SPA form. Both cases now pass.

The isolated Chromium harness covers email -> OTP -> password for both login and
registration in SPA and classic documents, no early prompt/write, one explicit
Save, and recipient-side checks of the encrypted username/password/domain.
It also checks persisted storage for the synthetic multi-step identifiers and
passwords. This reproduces the documented Coinbase flow structure; it is not
evidence of testing a real Coinbase account or every site-specific DOM variant.
The correction changes the extension head after the earlier clean cloud review;
that review is not a verdict on this new diff.

### Grant field selection during captured updates

The canonical writer consumes the Member API's per-grant `fieldSelectionMode`
and `selectedFieldIds`. All-grants are rebuilt from the current grantable Entry
fields. Selected-grants retain the original choice, intersected with the current
policy; absent metadata preserves the previously delivered field list. Empty
remaining scope blocks the update. Methods, expiry, remaining uses and recipient
remain unchanged. No new field value travels outside the encrypted envelopes.
