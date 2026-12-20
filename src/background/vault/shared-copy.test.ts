import { describe, expect, it } from 'vitest';
import { createEntryShareSnapshot, createPasskey, type MemberSecretV1 } from '@palladin/crypto';
import { sharedCopySecret } from './shared-copy';
import { shareSnapshot } from '../../shared/messaging/share-save';

const otp = 'otpauth://totp/Example:ada?secret=JBSWY3DPEHPK3PXP&issuer=Example&digits=6';
const field = (id: string, type: 'text' | 'multiline' | 'concealed' | 'totp', value: string) =>
  ({ id, label: id.startsWith('custom:') ? 'Extra' : '', type, value });

describe('received Entry conversion', () => {
  it('preserves credential password, TOTP, notes, description and custom fields', () => {
    const secret = sharedCopySecret({ schema: 'palladin.entry-share.v1', title: 'Example', entryType: 'credential', fields: [
      field('credential.username', 'text', 'ada'), field('credential.password', 'concealed', 'synthetic-password'),
      field('credential.url', 'text', 'https://example.com'), field('credential.totp', 'totp', otp),
      field('notes', 'multiline', 'synthetic note'), field('description', 'multiline', 'synthetic description'),
      field('custom:original', 'concealed', 'synthetic custom'),
      field('custom:second', 'totp', otp),
    ] });
    expect(secret.entryType).toBe('credential');
    if (secret.entryType !== 'credential') throw new Error('wrong type');
    expect(secret.content).toMatchObject({ username: 'ada', password: 'synthetic-password',
      url: 'https://example.com', urlDomain: 'example.com', notes: 'synthetic note' });
    expect(secret.description).toBe('synthetic description');
    expect(secret.content.totp?.secret).toBe('JBSWY3DPEHPK3PXP');
    expect(secret.content.customFields).toHaveLength(2);
    expect(secret.content.customFields[0]?.value).toBe('synthetic custom');
    expect(secret.content.customFields[1]?.value).toMatchObject({ secret: 'JBSWY3DPEHPK3PXP' });
    expect(secret.discoverable).toBe(true);
  });

  it('preserves a Key URL under its native policy instead of dropping it', () => {
    const secret = sharedCopySecret({ schema: 'palladin.entry-share.v1', title: 'API key', entryType: 'key', fields: [
      field('key.value', 'concealed', 'synthetic-key'), field('key.url', 'text', 'https://example.com'),
    ] });
    expect(secret.entryType).toBe('key');
    if (secret.entryType !== 'key') throw new Error('wrong type');
    expect(secret.content).toMatchObject({ value: 'synthetic-key', url: 'https://example.com' });
    expect(secret.agentFieldAccess['key.url']).toBe('onGrantValue');
  });

  it('rejects malformed and duplicate fields without partial mutation', () => {
    const base = { schema: 'palladin.entry-share.v1', title: 'Example', entryType: 'credential' };
    expect(() => sharedCopySecret({ ...base, fields: [field('credential.password', 'text', 'unsafe')] })).toThrow();
    expect(() => sharedCopySecret({ ...base, fields: [field('credential.password', 'concealed', 'a'),
      field('credential.password', 'concealed', 'b')] })).toThrow();
    expect(() => sharedCopySecret({ ...base, fields: [field('credential.totp', 'totp', 'bad')] })).toThrow();
  });

  it('rejects missing native fields instead of creating a truncated Entry', () => {
    const common = { schema: 'palladin.entry-share.v1', title: 'Synthetic entry' };
    const cases = [
      { entryType: 'credential', fields: [field('credential.url', 'text', 'https://example.com')] },
      { entryType: 'key', fields: [field('notes', 'multiline', 'Only a note')] },
      { entryType: 'script', fields: [field('script.interpreter', 'text', 'bash')] },
      { entryType: 'creditCard', fields: [field('creditCard.cardNumber', 'concealed', '4111111111111111')] },
    ];
    for (const candidate of cases) expect(() => sharedCopySecret({ ...common, ...candidate })).toThrow('Invalid shared copy');
  });

  it('preserves legitimately empty native values when their fields are present', () => {
    const secret = sharedCopySecret({ schema: 'palladin.entry-share.v1', title: 'Empty login', entryType: 'credential', fields: [
      field('credential.username', 'text', ''), field('credential.password', 'concealed', ''),
    ] });
    expect(secret.entryType).toBe('credential');
    if (secret.entryType !== 'credential') throw new Error('wrong type');
    expect(secret.content.username).toBe('');
    expect(secret.content.password).toBe('');
  });

  it('preserves card CVV and never exposes it to agents', () => {
    const secret = sharedCopySecret({ schema: 'palladin.entry-share.v1', title: 'Card', entryType: 'creditCard', fields: [
      field('creditCard.cardholderName', 'text', 'Ada'), field('creditCard.cardNumber', 'concealed', '4111111111111111'),
      field('creditCard.cvv', 'concealed', '123'), field('creditCard.expiryMonth', 'text', '12'),
      field('creditCard.expiryYear', 'text', '2030'),
    ] });
    if (secret.entryType !== 'creditCard') throw new Error('wrong type');
    expect(secret.content.cvv).toBe('123');
    expect(secret.agentFieldAccess['creditCard.cvv']).toBe('never');
  });

  describe('a passkey', () => {
    const passkey = (algorithm: -7 | -49): MemberSecretV1 => {
      const { content } = createPasskey({ rpId: 'login.example.com', rpName: 'Example', userHandle: 'dXNlci0x',
        username: 'ada', userDisplayName: null, algorithms: [algorithm], createdAt: '2026-12-16T10:20:30.123Z' });
      return { schema: 'palladin.member-secret.v1', memberLabel: 'Example', agentLabel: 'Example', discoverable: true,
        description: 'Work account', icon: null, color: null, entryType: 'passkey', agentFieldAccess: {},
        content: { ...content, fido2Extensions: { credProps: { rk: true } }, notes: 'desk',
          customFields: [{ id: 'custom:55555555-5555-4555-8555-555555555555', label: 'Device', type: 'concealed', value: 'kept' }] } };
    };

    it('saves the same key with notes, description and custom fields, used only by the runtime', () => {
      for (const algorithm of [-7, -49] as const) {
        const source = passkey(algorithm);
        const secret = sharedCopySecret(createEntryShareSnapshot(source));
        if (secret.entryType !== 'passkey' || source.entryType !== 'passkey') throw new Error('wrong type');
        const { customFields: _source, ...content } = source.content;
        expect(secret.content).toMatchObject(content);
        expect(secret.description).toBe('Work account');
        expect(secret.content.customFields).toMatchObject([{ label: 'Device', type: 'concealed', value: 'kept' }]);
        expect(secret.content.customFields[0]!.id).not.toBe(source.content.customFields[0]!.id);
        expect(secret.agentFieldAccess).toMatchObject({ 'passkey.privateKey': 'onGrantRuntime', 'passkey.fido2Extensions': 'never',
          notes: 'never', [secret.content.customFields[0]!.id]: 'never' });
      }
    });

    it('rejects a passkey that could not sign before any mutation', () => {
      const snapshot = createEntryShareSnapshot(passkey(-7));
      for (const id of ['passkey.privateKey', 'passkey.rpId', 'passkey.algorithm']) {
        const partial = { ...snapshot, fields: snapshot.fields.filter(item => item.id !== id) };
        expect(shareSnapshot.safeParse(partial).success, id).toBe(false);
        expect(() => sharedCopySecret(partial), id).toThrow('Invalid shared copy');
      }
      const wrong = { ...snapshot, fields: snapshot.fields.map(item => item.id === 'passkey.algorithm' ? { ...item, value: '-257' } : item) };
      expect(() => sharedCopySecret(wrong)).toThrow('Invalid shared copy');
      expect(shareSnapshot.safeParse({ ...snapshot, entryType: 'key' }).success).toBe(false);
    });
  });
});
