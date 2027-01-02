# Automatic connection to the web panel (extension connect v1)

Status: implemented for Chromium, pre-release (CVT-815, CVT-817). The contract is
`palladin-protocol` `contracts/extension-connect/v1`; this document records how
the extension applies it and which boundaries it enforces.

## What it does

A freshly installed, signed-out extension finishes its onboarding tutorial and
then connects itself to the unlocked web panel in the same browser profile. It
receives its **own** device session, the MasterKey and the Secret Key without a
password, second factor, QR code or SAS. The onboarding completion page shows
"Connecting to the panel", then "Connected as <e-mail>" with "Not my account".
When no unlocked panel answers, it shows "Open the panel" and ordinary
"Sign in"; a panel that unlocks later connects on its own. Firefox and Safari do
not connect automatically and keep ordinary sign-in.

## Channel and trust boundary

The unlocked panel opens a Chromium `externally_connectable` Port named
`palladin.extension-connect.v1`. The manifest's existing `<all_urls>` external
route (shared unlock) only routes; it grants no authority. The worker registers
`onConnectExternal` synchronously when it starts and loads the crypto core and
configuration afterwards, so a Port that wakes the worker is not lost.

The worker accepts a Port only when the browser-authored sender has no extension
ID or native application, `frameId` 0, an active document lifecycle, a
non-incognito tab and a document ID, and when both `sender.origin` and the origin
of `sender.url` equal the configured panel origin exactly (scheme, host, port).
Before it sends `request`, before it opens the offer and before it installs the
session it queries the tab's **current** top frame through
`webNavigation.getFrame`; another document, navigation, bfcache, a pending URL or
a replaced tab retires the route.

The configured panel is the active connection saved in extension-owned Settings
or, on a fresh install with none, the packaged pair of the build's API URL and
panel URL. The API base URL must be an exact origin. No message value is ever an
authority: the panel's `hello.accountId` is used only to skip a declined account.

## Eligibility

The worker answers `request` only when it is signed out (no in-memory session and
no sealed session envelope), no manual sign-in, Secret Key step, TOTP step or
unlock is in progress, and the tutorial has completed. Before the tutorial
completes a Port stays open and silent. A signed-in or locked extension, another
API origin or the declined account receives `unavailable`. At most one request is
outstanding across all Ports; after success every other Port receives
`unavailable`.

The Secret Key device wrapper has no "list accounts" operation, so the contract's
"no stored Secret Key" condition is checked for the offered account after the
envelope is opened and before redeeming: a browser that already keeps that
account's Secret Key for this API origin does not redeem, and the grant simply
expires.

## Transfer

1. The worker generates a RAM-only X-Wing key pair and a 32-byte nonce in the
   shared crypto core and sends `request`. Without an `offer` within 30 seconds it
   wipes the key pair and answers `unavailable`.
2. The core opens the offer against independent values: the configured API and
   panel origins, the browser-authored sender origin, `chrome.runtime.id`, its own
   nonce and the declined account. Shape, protocol, binding, lifetime or AEAD
   failures consume the one-time key without installing anything.
3. The worker redeems the grant secret over its own TLS request
   (`POST api/auth/extension-connect/grants/{grantId}/redeem`). The core then
   requires that Identity's response repeats the envelope context, names that
   account in the session and the key context, carries the key context whose
   digest the envelope bound, and that the MasterKey unwraps the member private
   key matching `keyContext.publicKey`.
4. The session installer stores the Secret Key in the identity-kdf v3 browser
   device wrapper, seals the durable session envelope with the MasterKey and
   publishes the keys in worker memory, rechecking the route, eligibility and
   cancellation synchronously before publication. Only then does it send `ack`.
5. Any failure after redeem wipes the keys, removes the written envelope and
   Secret Key, and revokes the new session with `POST api/auth/logout` using its
   own refresh token. A lost `ack` never undoes an installed session.

The extension never receives the panel's tokens or cookie. Its own lineage
survives panel lock or logout and is revoked independently.

## Failure and retry

A failed transfer closes the Port without `unavailable`, so the panel reconnects
with its backoff; that Port waits until the user chooses "Try again". Port loss,
a lifecycle change or a timeout cancels the attempt silently and wipes the
one-time key.

## Not my account

"Not my account" is accepted only for the session this worker installed. It
stores the declined account ID, revokes the extension's session, wipes the keys
and deletes that account's Secret Key wrapper entry (the existing
"Remove account from this browser" path). Automatic connection then skips that
account until a manual sign-in or unlock succeeds.

## Wake hint

The contract allows a value-free wake message to an already open panel tab. It
is not implemented: `scripting.executeScript` into the panel tab needs a host
permission for the panel origin, which a fresh install does not hold, and a relay
through the `<all_urls>` content script would add a new page-facing channel. No
manifest permission was added. The panel's own triggers (unlock, `pageshow`,
becoming visible and its reconnect backoff) start the connection.

## Stored state

Only value-free markers are stored in `chrome.storage.local`:
`palladin.extension-connect.v1.tutorial-completed` and
`palladin.extension-connect.v1.declined-account` (an account UUID). The
onboarding page talks to the worker over the private extension-page Port
`palladin.panel-connect.ui.v1`, accepted only from the onboarding document; it
carries the connection phase and the account e-mail, never a key, grant or token.
Logs and analytics contain no Secret Key, grant secret, envelope or token; the
business outcome is recorded by the backend.
