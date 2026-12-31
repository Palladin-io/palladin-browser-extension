import type { currentVaultPlaintext } from '@palladin/crypto';

type BankAccountSecret = Extract<currentVaultPlaintext.MemberSecretV1, { entryType: 'bankAccount' }>;
const FIELDS = ['memberLabel', 'agentLabel', 'description', 'icon', 'color', 'entryType', 'notes',
  'bankAccount.iban', 'bankAccount.accountHolder', 'bankAccount.bankName', 'bankAccount.bic'] as const;

/** A bank account is for its members only: no field may reach an Agent and the Entry is never discoverable. */
export function bankAccountMemberSecret(
  source: Pick<BankAccountSecret, 'schema' | 'memberLabel' | 'description' | 'icon' | 'color' | 'content'>,
): BankAccountSecret {
  return {
    ...source,
    entryType: 'bankAccount',
    agentLabel: null,
    discoverable: false,
    agentFieldAccess: Object.fromEntries([...FIELDS, ...source.content.customFields.map(field => field.id)]
      .map(id => [id, 'never' as const])),
  };
}
