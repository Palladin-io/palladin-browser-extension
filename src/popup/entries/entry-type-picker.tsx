import { EntryIcon } from '../components/EntryIcon';
import { useI18n, type TranslationKey } from '../i18n';
import { ENTRY_BANK_ACCOUNT, ENTRY_CREDENTIAL, ENTRY_CREDIT_CARD, ENTRY_KEY, ENTRY_MCP, ENTRY_SCRIPT } from '../vault/entry-type';
import type { EntryTypeCode } from '../../background/vault/entry-metadata';
import type { EntryType } from './AddEntryForm';

export type EntryTypeChoice = EntryType | 'mcp';

/**
 * Every type a member adds by hand, in list order; a passkey is created by a website.
 * Keyed by type, so a new `EntryType` does not compile until it is listed. See docs/ADDING-ENTRY-TYPE.md.
 */
export const ENTRY_TYPE_CHOICES: Record<EntryTypeChoice, { readonly code: EntryTypeCode; readonly label: TranslationKey }> = {
  credential: { code: ENTRY_CREDENTIAL, label: 'entry.typeCredential' },
  key: { code: ENTRY_KEY, label: 'entry.typeKey' },
  creditCard: { code: ENTRY_CREDIT_CARD, label: 'entry.typeCard' },
  bankAccount: { code: ENTRY_BANK_ACCOUNT, label: 'entry.typeBank' },
  script: { code: ENTRY_SCRIPT, label: 'entry.typeScript' },
  mcp: { code: ENTRY_MCP, label: 'mcp.server' },
};

export function EntryTypeRail({ type, mcp, disabled, onSelect }: {
  readonly type: EntryTypeChoice;
  readonly mcp: boolean;
  readonly disabled: boolean;
  onSelect(type: EntryTypeChoice): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const choices = Object.keys(ENTRY_TYPE_CHOICES) as EntryTypeChoice[];
  return <div className="entry-type-rail" role="group" aria-label={t('entry.type')}>
    {choices.filter(value => mcp || value !== 'mcp').map(value => {
      const { code, label } = ENTRY_TYPE_CHOICES[value];
      return <button key={value} type="button" title={t(label)} aria-pressed={value === type} disabled={disabled}
        onClick={() => { if (value !== type) onSelect(value); }}>
        <EntryIcon name={t(label)} type={code} /><span>{t(label)}</span>
      </button>;
    })}
  </div>;
}
