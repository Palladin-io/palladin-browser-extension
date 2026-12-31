/**
 * The fill request contract between the service worker and the isolated-world
 * content script.
 *
 * Native document-ID delivery uses chrome.tabs.sendMessage. Firefox 140–152
 * uses a separate private fill Port pinned to the original isolated document;
 * a secret-free browser-addressed probe verifies that document is still current.
 * Neither transport uses the CONTENT_PORT/main-world bridge or a broadcast.
 * A fill carries a decrypted secret; it must reach only the isolated world of
 * the target tab and MUST NEVER be relayed to the page's main world. Keeping it
 * on the direct request channel (which a web page cannot originate or observe)
 * makes that guarantee structural.
 *
 * SECURITY: the worker only ever sends this AFTER clearing every gate (session
 * unlocked, eTLD+1 match re-checked, HTTPS). The content script does not decide
 * whether to fill — it only performs the DOM write for a request it can attribute
 * to our own extension.
 */

export type FillFieldKind =
  | "totp"
  | "username"
  | "password"
  | "generated"
  | "cardholder"
  | "card-number"
  | "card-cvv"
  | "card-expiry-month"
  | "card-expiry-year"
  | "card-expiry"
  | "billing-address"
  | "iban";

/** One ready-to-write value. The content script maps `kind` to a detected input. */
export interface FillField {
  readonly kind: FillFieldKind;
  readonly value: string;
  readonly expiresAt?: number;
  readonly username?: string;
}

export const FILL_REQUEST_CHANNEL = "palladin.fill/request" as const;

/** Request envelope sent worker → isolated content script for the active tab. */
export interface FillRequestMessage {
  readonly channel: typeof FILL_REQUEST_CHANNEL;
  /** Top-frame document prepared before any secret was decrypted. */
  readonly documentId: string;
  /** Exact HTTPS origin observed in that document during preparation. */
  readonly expectedOrigin: string;
  /** Credential domain gate; null for explicit card/generated fills. */
  readonly expectedDomain: string | null;
  /** Explicit user intent: submit the owning login form after a successful credential fill. */
  readonly submit: boolean;
  /** Exact isolated-world login target for inline fills; null for popup and generated fills. */
  readonly loginTargetId: string | null;
  /** Only inline manual choice permits replacing current page values. Missing stays no-overwrite. */
  readonly intent?: "automatic" | "manual";
  /** Private worker-issued unlocked epoch, only for automatic provenance. */
  readonly automaticFillSessionId?: string;
  readonly fields: readonly FillField[];
}

/** Why a fill could not be performed on the page (value-free). */
export type FillFailureReason = "no-form" | "target-changed";

/** The content script's reply: filled, or nothing fillable was found. */
export type FillOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: FillFailureReason };

function isFillField(value: unknown): value is FillField {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const field = value as { kind?: unknown; value?: unknown; expiresAt?: unknown; username?: unknown };
  if (field.kind === "totp") return hasOnlyKeys(value as Record<string, unknown>, ["kind", "value", "expiresAt", "username"])
    && typeof field.value === "string" && /^(?:\d{6}|\d{8})$/.test(field.value)
    && typeof field.username === "string" && field.username.length <= 4096
    && typeof field.expiresAt === "number" && Number.isSafeInteger(field.expiresAt) && field.expiresAt > 0;
  if (!hasOnlyKeys(value as Record<string, unknown>, ["kind", "value"])) return false;
  if (field.kind === "iban") return typeof field.value === "string" && /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(field.value);
  return (
    (field.kind === "username"
      || field.kind === "password"
      || field.kind === "generated"
      || field.kind === "cardholder"
      || field.kind === "card-number"
      || field.kind === "card-cvv"
      || field.kind === "card-expiry-month"
      || field.kind === "card-expiry-year"
      || field.kind === "card-expiry"
      || field.kind === "billing-address") &&
    typeof field.value === "string"
  );
}

export function isFillRequestMessage(value: unknown): value is FillRequestMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (!hasOnlyKeys(record, [
    "channel",
    "documentId",
    "expectedOrigin",
    "expectedDomain",
    "submit",
    "loginTargetId",
    "fields",
    "intent",
    "automaticFillSessionId",
  ])) {
    return false;
  }
  const message = value as {
    channel?: unknown;
    documentId?: unknown;
    expectedOrigin?: unknown;
    expectedDomain?: unknown;
    submit?: unknown;
    loginTargetId?: unknown;
    fields?: unknown;
    intent?: unknown;
    automaticFillSessionId?: unknown;
  };
  return (
    message.channel === FILL_REQUEST_CHANNEL &&
    typeof message.documentId === "string" &&
    message.documentId.length >= 1 &&
    message.documentId.length <= 256 &&
    isCanonicalHttpsOrigin(message.expectedOrigin) &&
    (message.expectedDomain === null || (
      typeof message.expectedDomain === "string" &&
      message.expectedDomain.length >= 1 &&
      message.expectedDomain.length <= 253
    )) &&
    typeof message.submit === "boolean" &&
    (message.loginTargetId === null || (
      typeof message.loginTargetId === "string" &&
      message.loginTargetId.length >= 1 &&
      message.loginTargetId.length <= 256
    )) &&
    (message.intent === undefined || (message.loginTargetId !== null && message.submit === false
      && (message.intent === "automatic" || message.intent === "manual"))) &&
    (message.automaticFillSessionId === undefined || (message.intent === "automatic"
      && typeof message.automaticFillSessionId === "string" && /^[a-f0-9]{32}$/.test(message.automaticFillSessionId))) &&
    Array.isArray(message.fields) &&
    message.fields.length >= 1 &&
    message.fields.length <= 8 &&
    message.fields.every(isFillField) &&
    (message.loginTargetId === null || (
      message.submit === false &&
      ((message.fields.some((field) => field.kind === "password") &&
        message.fields.every((field) => field.kind === "username" || field.kind === "password"))
        || (message.expectedDomain !== null && message.intent !== undefined
          && message.fields.length === 1 && (message.fields[0].kind === "totp"
            || (message.fields[0].kind === "iban" && message.intent === "manual"))))
    )) &&
    (!message.fields.some(field => field.kind === "totp") || message.loginTargetId !== null) &&
    (!message.fields.some(field => field.kind === "iban")
      || (message.fields.length === 1 && message.expectedDomain !== null && message.submit === false)) &&
    (!message.submit || (
      message.fields.some((field) => field.kind === "password") &&
      message.fields.every((field) => field.kind === "username" || field.kind === "password")
    ))
  );
}

export function isFillOutcome(value: unknown): value is FillOutcome {
  if (typeof value !== "object" || value === null) return false;
  const outcome = value as { ok?: unknown; reason?: unknown };
  if (outcome.ok === true) return true;
  return outcome.ok === false && (
    outcome.reason === "no-form" || outcome.reason === "target-changed"
  );
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isCanonicalHttpsOrigin(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.origin === value;
  } catch {
    return false;
  }
}
