# Extension workspace redesign

The unlocked popup uses a 780 × 580 layout; authentication and first-run guidance use a 420px-wide compact layout whose height follows the current form, resizing in the existing native popup. Both are constrained to the browser's available
viewport height. The native Side Panel adapts to its available width. The Vault
has separate list and details columns, with a neutral selected row, Entry icon,
login/share actions, on-demand field reveals, TOTP and links to scoped management.
The generator is a header action; Add Entry is the primary plus button. Existing
sign-in, second factor, unlock, capture, settings and shared-unlock flows remain.

The footer intentionally opens the configured web panel on every browser. It replaces
the previous Open side panel action by product decision, not as a capability fallback.
The legacy `tests/browser/shared-unlock-side-panel.mjs` flow still assumes the removed
popup action and is not acceptance evidence for this redesigned navigation.

The Inbox view lists grant requests/history and reviews an authoritative request
before approval. Approval verifies the signed encrypted reason, re-opens the current
Entry, binds the envelope to the requested Agent and reviewed revision, and supports
time, use-count or until-revoked policies. Granular fields and methods are explicit;
Script execution uses the same package builder as the existing credential writer.
Deny and revoke use their existing backend endpoints. The Inbox tab shows a
pending-request count. Authenticated SignalR notifications carry only a value-free
workspace invalidation to the popup, which fetches authoritative REST state; a
30-second foreground poll repairs missed notifications. An open review is preserved.

Sharing sends a complete encrypted snapshot. Supported options are 1/24/72/168 hours,
unlimited or 1–100 receipts, anyone-with-link or up to 20 distinct named recipients,
password/PIN protection, and first-receipt notifications. Each named recipient receives
an independent link. A failed create retries the same challenge and ciphertext; a
partially completed recipient batch retries only unfinished recipients. Links and
retry state stay in memory and are discarded on view close or lock. The list supports
revocation and changing/removing protection. Existing links cannot be recovered.

Logs use the organization audit endpoint with filters and cursor pagination. Entry and
Vault labels are resolved from unlocked metadata, while human actors use one memory-only
current/former member directory with at most one missing-ID repair per unlocked surface.
Unknown event types remain visible with a neutral presentation. The Entry chip is bound by
the record's `entryId` and shows the Entry name with a separate login chip from the unlocked MemberIndex (long values keep both ends, full value on hover), so Entries
on the same domain stay distinguishable; locked, deleted or inaccessible Entries show
`Unavailable entry · prefix…suffix`. The login is the Entry's current login; the audit record holds only the opaque Entry ID, so when the Entry changed after the event the login is marked current rather than presented as the login used then.

An MCP server Entry has its own details: connection state, the Entry with its API key or
sign-in, two settings and a Tools view. `GET …/mcp-servers/{entryId}` returns sealed objects;
the worker opens them with the keys of the current MemberSecret as core key handles and frees
the handles after each command. The popup receives display fields only: no key, token, header
value or full URL. A change applies to the policy and catalog the worker last showed under that
`viewId`, and the server compares their revisions. Tools of a catalog that does not open, or that
no member approved while approval is required, are not shown. An unreadable server is an error
of that Entry alone; the list, autofill and the Vault cache are not affected.

"MCP server" in the add form takes a URL or an `mcpServers` configuration, finds out how the
server signs members in, and stores the server after its tools were listed. The worker holds the
flow, so it goes on when the permission prompt or the sign-in window closes the popup; the popup
resumes at the step the worker reports. A new API key becomes its own Key Entry in the same
request. The rules for the requests are in [ARCHITECTURE.md](ARCHITECTURE.md#mcp-servers).

## Security boundary

Only the existing trusted extension-page handler accepts `workspace/*` messages. Its
strict command schema accepts specific operations and bounded user input, never an
arbitrary URL or bearer token. The worker owns all API traffic, keys and crypto. Session
identity and server configuration are fenced across asynchronous work; locking aborts
requests and clears retry state. Approval validates envelope coordinates independently
of the supplied envelope. Plaintext is returned only to the extension-owned selected
Entry/review UI. No workspace material is stored or logged.

## Dependency and delivery gate

The extension pins the published `@palladin/crypto@0.13.0` registry package and
lockfile integrity. This additive SDK release includes Entry-sharing and signed-reason
APIs from crypto PR27, merged as `d855c1ef6fc3116c11fcf9d828067a050db7f5f5`
and published through the verified signed-tag workflow for `v0.13.0`.

Build and validation must start from `npm ci`; locally substituted SDK files are
not release evidence. Merging this change does not authorize a browser-store release.

## Validation

- Worker tests cover untrusted commands, fixed routes, lock/server changes, late results,
  ciphertext-only share requests, idempotent retries, request/Entry coordinates, stale
  revisions, method expansion and invalid signed reasons.
- UI tests cover delayed secret responses after unmount, named-recipient partial retries,
  directory repair and the existing login/generator/capture behavior.
- `node tests/browser/workspace.mjs` drives the real Chromium popup against disposable
  synthetic provider fixtures: sign-in, create Entry, details, create/revoke share,
  audit identity, lock/unlock and light/dark/settings screenshots. It does not establish
  staging acceptance, Firefox/Safari runtime support or store readiness. Theme selection
  uses an ordinary test DOM change event; security-sensitive actions use trusted clicks.

## Asset provenance

Inter Latin/Latin Extended variable WOFF2 files and `INTER-LICENSE.txt` are reused from
the first-party landing page (SIL Open Font License). `brand-grain.svg` is the first-party
landing texture. The extension's existing reviewed T02 logo source and manifest icons
are unchanged.

The workspace surface treatment follows landing VaultPresentations/TransferScenes: thin tab separators, a short static active marker, raised neutral cards and subtle shadows. Popup and Entry type icons use the locally bundled Lucide React package (ISC), matching the web icon family. No remote icon font or script is loaded.

Auth uses the same horizontal shield/wordmark header and full-surface grain as the
unlocked workspace, with settings on the right. Bundled Inter renders the 19px
wordmark at weight 800 with -0.01em tracking. Rotating welcome lines are not used.
Native acceptance verifies the loaded font, compact form dimensions and stable
unlocked dimensions across Settings.

Sharing overview uses a single aggregate page and scroll continuation. Effective
active links precede inactive links; each group is newest first. Status tags and
edit/revoke icons keep rows compact; dates remain in details. Protection editing
opens directly, revocation asks for confirmation, and the web action opens the
selected Entry in the configured panel. Backend PR80 provides matching global
keyset ordering. This is a live list: lifecycle changes can move links between
pages, so the client deduplicates IDs and refreshes from the beginning to repair.

## Multiple external sign-in methods

Login creation uses a compact sign-in method editor as the final section before the
footer. Entry detail shows each configured method as a "Sign in with" row (account, provider logo at the end opening the editor) inside the Details card, with no
heading, empty state or add action when none exist. Each encrypted method has a stable custom field ID;
worker mutations preserve all neighboring legacy, v2 and opaque fields and policies.
OAuth-only Login creation is supported. Other create types reject sign-in input.
The independently validated popup command names one exact method ID for edits or
removal; null explicitly adds. Capture confirmation appends a method and preserves
its existing browser document/origin/session fences. See [federated sign-in methods](FEDERATED-SIGNIN.md)
for compatibility, disclosure and pending SDK publication gates.

### Entry-scoped authenticator scan

The QR action expands inline under the current Entry. Its native confirmation
uses that Entry directly, without an account picker or redundant QR metadata.
A short warning explains a different website and any existing authenticator
replacement. Cancel is on the left; Save, or Replace when TOTP exists, is on the
right. Clicking that action explicitly confirms the displayed mismatch and
replacement for this operation. Collapsing the section never saves. Passive
capture keeps its existing review flow; worker target, document and freshness
checks and autofill policy are unchanged.
