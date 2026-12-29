# Shared-unlock connection configuration

Settings and onboarding use the same extension-owned editor. Each saved public
configuration contains one API URL, one panel URL, the shared-unlock switch
and explicit HTTP consent. The editor shows only the two address fields and
security controls, without a connection-name field, saved-connection selector or
success notice. The existing storage contract retains its internal name field,
derived from the panel URL, so existing configurations remain readable.
Only one configuration is active; switching
API/panel retires the previous account session and clears its encrypted cache.
This is not simultaneous multi-account support. No key or token is stored in a
connection configuration.

While the user has saved no connection and the API address is the packaged one,
the active connection is the API/panel pair packaged with the build
(`VITE_API_URL`, `VITE_WEB_APP_URL`), with shared unlock enabled. This is the same
pair Extension Connect already trusts on a fresh install. Settings shows it, and
saving it with shared unlock off is durable. The packaged pair never applies when
any connection is saved, when the API address differs, when stored connection
metadata is unreadable, or when either packaged address uses HTTP.

For every other server the user explicitly saves the pair; an arbitrary page
cannot propose or install it. API-only settings for another server and
`VITE_SHARED_UNLOCK_ENVIRONMENTS` do not authorize a panel for shared unlock. The configured panel origin (scheme, host and port) is
the boundary; a path prefix controls links, not isolation from other scripts on
the same origin. The panel must independently configure the expected distributed
extension ID. A matching domain with the wrong installed extension ID still fails.

Manifest external-connect patterns permit routing from arbitrary self-hosted
addresses. They grant no key/session authority. The worker checks the active pair,
the browser-provided sender, top frame, exact origin/port and current document
before creating a coordinator. Firefox discovery returns only an approved-origin
boolean; its extension bridge still requires the native parent-document checks.
Chromium requests optional API access; Firefox/Safari also request the configured
panel origin for their platform transport. Declared optional HTTP permissions do
not grant access to every HTTP site.

Shared unlock starts enabled for a newly entered configuration. Disabling it
cancels browser cooperation and saves the authenticated account preference through
its existing revision-fenced endpoint. It does not lock/logout a completed own
session. A failed preference save is shown as failure. Signed-out configuration
stores only the local switch. A locked existing session without in-memory tokens
cannot report a successful account-preference change; saving fails until it is
unlocked. Use production restores the complete API/panel pair, preserving a
matching saved production configuration when available. Existing account OFF, MFA and
absolute/offline expiry are retained. Idle erases only own keys: a still-live peer
may hand back the same authorization, bounded by that peer's own idle deadline. Manual lock/logout propagation uses the existing
Identity lifecycle once a pair is active.

On password unlock, a rejected cached access token triggers one durable session
refresh before the account read and sharing preparation are retried. Rotation uses
the password-derived keys without publishing them to the unlocked session first.
The pending-envelope marker, lifecycle cancellation and proof wiping remain in
force. A rejected refresh requires sign-in; a transient network failure may still
allow ordinary local unlock without sharing authority. Unlock does not recreate
authority later from a peer request or a background retry.

If a manual closing interrupts first link creation, repair creates that same
never-observed link in its locked state and delivers the retained closing before
preparing fresh sharing authority. A previously observed missing link is not
recreated; conflicts retain the pending intent.

After reinstall, Web can counter-propose its established profile link before any
crypto offer. Extension replaces only its own unused allocation, acknowledges the
retained ID, and runs the ordinary Identity/crypto checks. The established Web
link and all its future lock/logout/disconnect actions remain authoritative; no
existing root is rebound to another server link. Both updated clients are required.

A nonsensitive `admissionAttempted` marker is persisted before source activation
or receiver admission. Legacy markers default to unknown/used; only successful
first-create repair can establish that a previously missing allocation was unused.
Pending closing and explicit disconnect prevent replacement, and the unused
allocation's closing floor is preserved in the account expiry store. A cancelled
or failed storage write retains the old marker. Two previously used, different
groups are not silently merged. No keys, tokens, new permissions or backend
migration are involved.

HTTP requires explicit consent for both entered addresses, including localhost.
Editing either address clears the draft consent. Legacy/build HTTP configuration
does not bypass that consent at network-client creation. Consent is durable for
the saved pair, not one browser session. No certificate error is ignored, no
HTTPS request is downgraded, and ordinary autofill remains HTTPS-only.

A source whose access token expired while idle performs one durable refresh and
repeats link preparation once. Other failures are not retried.

## Current rollout gates

The native Chromium test proves default rejection, dynamic approval without an
environment rebuild, exact-port/host/iframe rejection, document replacement and
OFF/ON channel cancellation. It does not perform an Identity/MK handoff.

The consumers pin the published crypto 0.12.0 release. Its SHA-256/HKDF
implementation preserves existing vectors without requiring SubtleCrypto. Web
uses exclusive, empty IndexedDB transactions when Web Locks are unavailable;
publication and local pause/link/expiry writes share the same transaction fence.
No keys or tokens are persisted by this lock fallback. The extension passes only
the active configuration's independent HTTP approval to session-envelope crypto.

A real Chromium Identity run on `http://panel.palladin.test` passed 39 checks:
registration/login, shared unlock, Entry decryption, worker restart, manual
lock/logout, preference OFF/retry/conflict and concurrent documents. The browser confirmed a non-secure context without SubtleCrypto or
Web Locks. A separate two-document native test passed eight publication and
pause/lock/logout/expiry checks. The fixture API still used its already declared
localhost:5000 permission. A subsequent run exercised HTTP consent and address-edit consent reset through
the real Settings form. Its full 24-check run also passed real 15-minute Web
idle while the active extension kept decrypting, persistent denial after reload,
zero steady retries, rejected-session cleanup and fresh manual recovery.
A separate headed Chromium run with both panel and API on non-loopback HTTP
names passed 20 Identity/Entry checks. It used the real Settings form and native
optional API host-permission dialog, then verified shared unlock, decryption,
worker restart and manual lock/logout. The fixture maps both names to loopback;
it does not test a real LAN transport. The panel build requires explicit
`PALLADIN_ALLOW_INSECURE_HTTP_CONNECTIONS=true` for a remote HTTP API, separately
from the user's extension consent. HTTPS remains the default.
Full authenticated staging and platform acceptance remain separate rollout gates.
Crypto 0.12.0 was published through the verified signed tag and trusted npm
workflow. The consumer lock now uses its registry integrity, and registry-backed
installation passed. Consumer CI and final deployment acceptance remain required. Firefox/Safari builds are not runtime acceptance.
The original staging artifact additionally needs an ID matching the panel's
independently configured distribution ID; changing routing alone cannot fix that.

Connection replacement removes optional origins no longer referenced by any saved
pair, retaining required hosts and other ports on a still-used host. Failed
persistence removes unused attempted origins. Share-save separately authorizes
the active panel/API pair from browser sender metadata, including when shared
unlock is OFF; content-script relay is untrusted and has no build-time allowlist.

Safari/Firefox optional host patterns omit ports, matching their manifest
representation. The saved API/panel URLs and runtime message authorization still
retain and enforce exact ports. Safari's native `WKWebExtensionMatchPattern`
rejects a port-bearing host pattern; see the WebKit `UserContentURLPattern` parser.

## Fresh authority after a Web manual unlock

Chromium additionally accepts `palladin.shared-unlock.browser.v2`. Its state frame
advertises the source authorization sequence for direction selection only. An
already-unlocked Extension may receive a strictly newer Web authorization for the
same account. The receiver independently checks the committed Identity sequence
against the selection and its captured own authority, verifies identical account
keys, and keeps the existing live key objects. It replaces only its own committed
session and inherited limits, preserving activity timestamps and the stricter
existing/received deadlines. This is not activity and emits no unlock notification.

Replacement is serialized with durable-session writes and token refresh. Failure
preserves the old own session where still current, wipes candidate keys and
revokes only the newly issued receiver session. Expiry denial metadata is never
rolled back. A worker restart remains locked, whether its sealed envelope belongs
to the old or newly committed session. Lock, logout, OFF, revocation and account
changes continue to cancel admission.

The Web client tries v2 on Chromium and uses v1 after an unsuccessful handshake;
a failed live v2 operation never causes downgrade. v1 retains its original state
schema and locked-receiver behavior. Firefox and Safari remain on v1. This repair
does not replace an already-unlocked Web session or alter browser cookie handling.
Both updated components are required for authority convergence; legacy mixed
versions keep ordinary shared unlock. Reload the panel after updating the extension
to negotiate the newer transport in a document that previously selected v1.
