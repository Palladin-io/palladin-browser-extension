import {
  AgentSubmissionCryptoError,
  credentialHost,
  defaultCredentialAgentFieldAccess,
  type AgentSubmissionErrorCode,
  type currentVaultPlaintext,
  type TotpParams,
} from '@palladin/crypto';

type MemberSecretV1 = currentVaultPlaintext.MemberSecretV1;

// Frozen by palladin-protocol contracts/agent-submission; v2 adds typed custom fields, v4 is v2 with any address as the URL.
const SUBMISSION_PAYLOAD_V1_SCHEMA = 'palladin.agent-submission-payload.v1';
const TYPED_FIELD_SCHEMAS: ReadonlySet<string> = new Set([
  'palladin.agent-submission-payload.v2',
  'palladin.agent-submission-payload.v4',
]);

export const SUBMISSION_KIND = { new: 1, update: 2 } as const;
export const SUBMISSION_ENTRY_TYPE = { key: 0, credential: 1 } as const;

export type SubmissionCustomField =
  | { id: string; label?: string; type: 'text' | 'multiline' | 'concealed'; value: string }
  | { id: string; label?: string; type: 'totp'; value: TotpParams };

/** Verified by the crypto core against the submission contract before it reaches this module. */
export interface AgentSubmissionPayload {
  schema: string;
  identity: Record<string, unknown>;
  label?: string;
  description?: string;
  content: {
    value?: string;
    username?: string;
    password?: string;
    url?: string;
    notes?: string;
    customFields?: SubmissionCustomField[];
  };
}

function fail(code: AgentSubmissionErrorCode): never {
  throw new AgentSubmissionCryptoError(code);
}

/** Any other schema, e.g. an MCP server proposal, cannot become a Credential or Key here. */
function hasTypedFields(payload: AgentSubmissionPayload): boolean {
  if (TYPED_FIELD_SCHEMAS.has(payload.schema)) return true;
  if (payload.schema === SUBMISSION_PAYLOAD_V1_SCHEMA) return false;
  fail('unsupported-version');
}

export function submissionEntryTypeName(entryType: unknown): 'key' | 'credential' | null {
  return entryType === SUBMISSION_ENTRY_TYPE.key ? 'key'
    : entryType === SUBMISSION_ENTRY_TYPE.credential ? 'credential' : null;
}

export function urlCredentialHost(url: string | null | undefined): string | null {
  if (!url || !URL.canParse(url)) return null;
  const { protocol } = new URL(url);
  return protocol === 'https:' || protocol === 'http:' ? credentialHost(url) : null;
}

/**
 * Secrets enter the Entry exactly as the Agent sent them. Vault protocol 2 fails
 * closed on non-NFC MemberSecret strings, so such a submission is refused rather than altered.
 */
function assertNfcSecrets(content: AgentSubmissionPayload['content']): void {
  for (const value of Object.values(content)) {
    if (typeof value === 'string' && value !== value.normalize('NFC')) fail('secret-not-nfc');
  }
}

const nfc = (value: string | undefined): string | null => value?.normalize('NFC') ?? null;

function newEntrySecretFromV1Submission(payload: AgentSubmissionPayload, label: string): MemberSecretV1 {
  const type = submissionEntryTypeName(payload.identity.entryType);
  const content = payload.content;
  assertNfcSecrets(content);
  const name = label.trim().normalize('NFC');
  if (!name) fail('missing-field');
  const common = {
    schema: 'palladin.member-secret.v1' as const,
    memberLabel: name, agentLabel: name, discoverable: true,
    description: null, icon: null, color: null,
  };
  if (type === 'credential') return {
    ...common, entryType: 'credential', agentFieldAccess: defaultCredentialAgentFieldAccess([]),
    content: {
      username: content.username ?? '', password: content.password ?? '',
      url: nfc(content.url), urlDomain: urlCredentialHost(content.url), totp: null,
      notes: nfc(content.notes), customFields: [],
    },
  };
  if (type === 'key') return {
    ...common, entryType: 'key',
    agentFieldAccess: {
      memberLabel: 'never', agentLabel: 'discovery', description: 'never', icon: 'never', color: 'never',
      entryType: 'discovery', notes: 'onGrantValue', 'key.value': 'onGrantValue',
      ...(content.url ? { 'key.url': 'onGrantValue' as const } : {}),
    },
    content: { value: content.value ?? '', url: nfc(content.url), notes: nfc(content.notes), customFields: [] },
  };
  fail('unsupported-entry-type');
}

/**
 * Applies only the fields present in an update submission to the decrypted
 * target revision. Custom fields, TOTP and the Agent Visibility Policy of
 * existing fields are never changed.
 */
function mergeV1SubmissionUpdate(current: MemberSecretV1, payload: AgentSubmissionPayload, label?: string): MemberSecretV1 {
  const type = submissionEntryTypeName(payload.identity.entryType);
  if (type !== current.entryType) fail('entry-type-mismatch');
  const content = payload.content;
  assertNfcSecrets(content);
  const memberLabel = label?.trim() ? label.trim().normalize('NFC') : current.memberLabel;
  if (current.entryType === 'credential') {
    const url = 'url' in content ? content.url! : current.content.url;
    return {
      ...current,
      memberLabel,
      content: {
        ...current.content,
        password: content.password ?? current.content.password,
        username: content.username ?? current.content.username,
        url,
        urlDomain: 'url' in content ? urlCredentialHost(url) : current.content.urlDomain,
        notes: 'notes' in content ? content.notes! : current.content.notes,
      },
    };
  }
  if (current.entryType === 'key') {
    const addsUrl = 'url' in content && !('key.url' in current.agentFieldAccess);
    return {
      ...current,
      memberLabel,
      // The schema requires a key.url entry once a URL exists; a submission never widens Agent access.
      agentFieldAccess: addsUrl ? { ...current.agentFieldAccess, 'key.url': 'never' } : current.agentFieldAccess,
      content: {
        ...current.content,
        value: content.value ?? current.content.value,
        ...('url' in content ? { url: content.url! } : {}),
        notes: 'notes' in content ? content.notes! : current.content.notes,
      },
    };
  }
  fail('entry-type-mismatch');
}

/** Additive typed fields: stable-ID upserts, no deletion and no permission widening. */
function applyTypedFields(secret: MemberSecretV1, payload: AgentSubmissionPayload): MemberSecretV1 {
  const fields = secret.content.customFields.map(field => ({ ...field }));
  const access = { ...secret.agentFieldAccess };
  if (secret.entryType === 'key' && typeof secret.content.url === 'string') access['key.url'] ??= 'never';
  for (const proposed of payload.content.customFields ?? []) {
    const index = fields.findIndex(field => field.id === proposed.id);
    const existing = fields[index];
    if (existing && existing.type !== proposed.type) fail('invalid-field');
    const label = proposed.label ?? existing?.label;
    if (!label) fail('missing-field');
    const next = { ...proposed, label };
    if (existing) fields[index] = next;
    else { fields.push(next); access[proposed.id] = 'never'; }
  }
  return { ...secret, description: payload.description ?? secret.description,
    agentFieldAccess: access, content: { ...secret.content, customFields: fields } } as MemberSecretV1;
}

/** Sparse updates can only be saved as new when all required values and labels exist. */
export function submissionCanCreateEntry(payload: AgentSubmissionPayload): boolean {
  if (!TYPED_FIELD_SCHEMAS.has(payload.schema)) return payload.schema === SUBMISSION_PAYLOAD_V1_SCHEMA;
  return Boolean(payload.identity.entryType === SUBMISSION_ENTRY_TYPE.credential
    ? payload.content.username && payload.content.password : payload.content.value)
    && (payload.content.customFields ?? []).every(field => Boolean(field.label));
}

export function newEntrySecretFromSubmission(payload: AgentSubmissionPayload, label: string): MemberSecretV1 {
  if (!hasTypedFields(payload)) return newEntrySecretFromV1Submission(payload, label);
  if (!submissionCanCreateEntry(payload)) fail('missing-field');
  return applyTypedFields(newEntrySecretFromV1Submission(payload, label), payload);
}

export function mergeSubmissionUpdate(current: MemberSecretV1, payload: AgentSubmissionPayload, label?: string): MemberSecretV1 {
  if (!hasTypedFields(payload)) return mergeV1SubmissionUpdate(current, payload, label);
  return applyTypedFields(mergeV1SubmissionUpdate(current, payload, label), payload);
}

/** Whether an update proposal replaces a secret that the Agent has probably already changed on the site. */
export function submissionReplacesSecret(payload: AgentSubmissionPayload): boolean {
  return !TYPED_FIELD_SCHEMAS.has(payload.schema) || payload.content.password !== undefined;
}
