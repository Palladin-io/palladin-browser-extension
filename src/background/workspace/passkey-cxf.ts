import { toBase64Url, type MemberSecretV1 } from '@palladin/crypto';

type PasskeySecret = Extract<MemberSecretV1, { entryType: 'passkey' }>;

function seconds(instant: string | null): number | undefined {
  const time = instant ? Date.parse(instant) : Number.NaN;
  return Number.isNaN(time) ? undefined : Math.floor(time / 1000);
}

/**
 * One passkey as a FIDO CXF 1.0 file, the same shape the web panel copies (`toCxfPasskeyJson`),
 * so a Palladin CXF import restores it as the same passkey.
 */
export function passkeyCxfJson(secret: PasskeySecret, now = new Date()): string {
  const passkey = secret.content;
  const createdAt = seconds(passkey.createdAt);
  const credentials: unknown[] = [{
    type: 'passkey', credentialId: passkey.credentialId, rpId: passkey.rpId, username: passkey.username,
    userDisplayName: passkey.userDisplayName ?? passkey.username, userHandle: passkey.userHandle ?? '',
    key: passkey.privateKey, ...(passkey.fido2Extensions ? { fido2Extensions: passkey.fido2Extensions } : {}),
  }];
  if (passkey.notes) credentials.push({ type: 'note', content: { fieldType: 'string', value: passkey.notes } });
  const text = (value: string) => toBase64Url(new TextEncoder().encode(value));
  return JSON.stringify({
    version: { major: 1, minor: 0 },
    exporterRpId: 'palladin.io',
    exporterDisplayName: 'Palladin',
    timestamp: Math.floor(now.getTime() / 1000),
    accounts: [{ id: text('palladin'), username: '', email: '', collections: [], items: [{
      id: text(passkey.credentialId),
      ...(createdAt === undefined ? {} : { creationAt: createdAt }),
      title: secret.memberLabel,
      scope: { urls: [`https://${passkey.rpId}`], androidApps: [] },
      credentials,
    }] }],
  }, null, 2);
}
