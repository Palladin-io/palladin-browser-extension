import { AgentSubmissionCryptoError, createCapturedCredentialSecret, type currentVaultPlaintext } from '@palladin/crypto';
import { describe, expect, it } from 'vitest';
import { mergeSubmissionUpdate, newEntrySecretFromSubmission, submissionCanCreateEntry, type AgentSubmissionPayload } from './submission-secret';

const V2 = 'palladin.agent-submission-payload.v2';
const V4 = 'palladin.agent-submission-payload.v4';
const credential = (content: AgentSubmissionPayload['content'], schema = 'palladin.agent-submission-payload.v1'): AgentSubmissionPayload =>
  ({ schema, identity: { entryType: 1 }, content });
const existing = createCapturedCredentialSecret({ label: 'Mail', username: 'alice', password: 'old', url: 'https://mail.example.com', urlDomain: 'mail.example.com' });
const key: currentVaultPlaintext.MemberSecretV1 = { schema: 'palladin.member-secret.v1', entryType: 'key', memberLabel: 'API', agentLabel: 'API',
  discoverable: true, description: null, icon: null, color: null,
  agentFieldAccess: { memberLabel: 'never', agentLabel: 'discovery', description: 'never', icon: 'never', color: 'never',
    entryType: 'discovery', notes: 'onGrantValue', 'key.value': 'onGrantValue' },
  content: { value: 'old-key', notes: null, customFields: [] } };

describe('agent submission to Entry plaintext', () => {
  it('creates a Credential with the default Agent visibility policy and the URL host', () => {
    const secret = newEntrySecretFromSubmission(credential({ username: 'bob', password: 'pw', url: 'https://Login.Example.com/x' }), ' Example ');
    expect(secret).toMatchObject({ memberLabel: 'Example', agentLabel: 'Example', icon: null,
      agentFieldAccess: existing.agentFieldAccess,
      content: { username: 'bob', password: 'pw', urlDomain: 'login.example.com', totp: null, customFields: [] } });
  });

  it('updates only proposed values and keeps the name unless the Agent proposes one', () => {
    expect(mergeSubmissionUpdate(existing, credential({ password: 'new' }))).toEqual({ ...existing, content: { ...existing.content, password: 'new' } });
    expect(mergeSubmissionUpdate(existing, credential({ password: 'new' }), 'Mail 2').memberLabel).toBe('Mail 2');
  });

  it('never widens Agent access when an update adds a Key URL or a custom field', () => {
    const next = mergeSubmissionUpdate(key, { schema: V2, identity: { entryType: 0 },
      content: { url: 'https://api.example.com', customFields: [{ id: 'custom:token', label: 'Token', type: 'concealed', value: 'v' }] } });
    expect(next.agentFieldAccess).toMatchObject({ 'key.url': 'never', 'custom:token': 'never', 'key.value': 'onGrantValue' });
  });

  it.each([
    ['a secret that is not NFC', () => newEntrySecretFromSubmission(credential({ username: 'a', password: 'é' }), 'X'), 'secret-not-nfc'],
    ['an update of a different Entry type', () => mergeSubmissionUpdate(key, credential({ password: 'p' })), 'entry-type-mismatch'],
  ])('refuses %s', (_case, apply, code) => {
    expect(apply).toThrow(new AgentSubmissionCryptoError(code as 'secret-not-nfc'));
  });

  it.each([V2, V4])('allows saving a sparse update as a new Entry only when it is complete (%s)', schema => {
    expect(submissionCanCreateEntry(credential({ password: 'p' }, schema))).toBe(false);
    expect(submissionCanCreateEntry(credential({ username: 'u', password: 'p' }, schema))).toBe(true);
  });

  it.each(['ssh://deploy@build.example.com:22', 'db.example.com:5432', 'nas.local'])('keeps the v4 address %s without a website host', url => {
    const customFields = [{ id: 'custom:port', label: 'Port', type: 'text' as const, value: '22' }];
    const payload = { ...credential({ username: 'u', password: 'p', url, customFields }, V4), description: 'Build host' };
    expect(newEntrySecretFromSubmission(payload, 'Build')).toMatchObject({ description: 'Build host', content: { url, urlDomain: null, customFields } });
    expect(mergeSubmissionUpdate(existing, payload)).toMatchObject({ description: 'Build host', content: { url, urlDomain: null, customFields } });
  });

  it.each(['palladin.agent-submission-payload.v3', 'palladin.agent-submission-payload.v5'])('refuses the schema %s', schema => {
    const payload = credential({ username: 'u', password: 'p' }, schema);
    expect(submissionCanCreateEntry(payload)).toBe(false);
    expect(() => newEntrySecretFromSubmission(payload, 'X')).toThrow(new AgentSubmissionCryptoError('unsupported-version'));
    expect(() => mergeSubmissionUpdate(existing, payload)).toThrow(new AgentSubmissionCryptoError('unsupported-version'));
  });
});
