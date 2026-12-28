import { createPasskey, type MemberSecretV1 } from '@palladin/crypto';
import { describe, expect, it } from 'vitest';
import { passkeyCxfJson } from './passkey-cxf';

type PasskeySecret = Extract<MemberSecretV1, { entryType: 'passkey' }>;

const { content } = createPasskey({
  rpId: 'login.example.com', rpName: 'Example', userHandle: 'dXNlci0x', username: 'alice',
  userDisplayName: 'Alice', algorithms: [-49], createdAt: '2026-03-14T09:00:00.000Z',
});
const secret = { memberLabel: 'Work', entryType: 'passkey', content: { ...content, notes: 'desk', customFields: [] } } as unknown as PasskeySecret;

describe('passkeyCxfJson', () => {
  it('writes the whole passkey as one CXF 1.0 item a CXF import reads', () => {
    const file = JSON.parse(passkeyCxfJson(secret, new Date('2026-12-20T10:00:00Z')));
    expect(file).toMatchObject({ version: { major: 1, minor: 0 }, exporterRpId: 'palladin.io', timestamp: 1_797_760_800 });
    expect(file.accounts).toHaveLength(1);
    const [item] = file.accounts[0].items;
    expect(item).toMatchObject({ title: 'Work', creationAt: 1_773_478_800, scope: { urls: ['https://login.example.com'] } });
    expect(item.credentials).toEqual([
      { type: 'passkey', credentialId: content.credentialId, rpId: 'login.example.com', username: 'alice',
        userDisplayName: 'Alice', userHandle: 'dXNlci0x', key: content.privateKey },
      { type: 'note', content: { fieldType: 'string', value: 'desk' } },
    ]);
  });

  it('keeps imported FIDO2 extensions and leaves out what the passkey does not have', () => {
    const imported = { ...secret, content: { ...secret.content, userHandle: null, userDisplayName: null, createdAt: null, notes: null,
      fido2Extensions: { hmacCredentials: [] } } } as PasskeySecret;
    const [item] = JSON.parse(passkeyCxfJson(imported)).accounts[0].items;
    expect(item.creationAt).toBeUndefined();
    expect(item.credentials).toEqual([expect.objectContaining({ userHandle: '', userDisplayName: 'alice', fido2Extensions: { hmacCredentials: [] } })]);
  });
});
