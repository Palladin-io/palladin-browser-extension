import { ListFilter } from 'lucide-react';
import { useI18n } from '../i18n';
import { ENTRY_BANK_ACCOUNT, ENTRY_CREDENTIAL, ENTRY_CREDIT_CARD, ENTRY_KEY, ENTRY_MCP, ENTRY_PASSKEY, ENTRY_SCRIPT } from '../vault/entry-type';
import { FilterSelect } from './FilterSelect';

export interface VaultFiltersProps {
  vaults: [id: string, name: string][];
  vaultIds: string[] | null;
  types: string[];
  onVaultIds(value: string[] | null): void;
  onTypes(value: string[]): void;
}

export function VaultFilters({ vaults, vaultIds, types, onVaultIds, onTypes }: VaultFiltersProps): React.JSX.Element {
  const { t } = useI18n();
  const typeOptions: [string, string][] = [
    [String(ENTRY_CREDENTIAL), t('entry.typeCredential')],
    [String(ENTRY_PASSKEY), t('vault.typePasskeys')],
    [String(ENTRY_KEY), t('entry.typeKey')],
    [String(ENTRY_CREDIT_CARD), t('entry.typeCard')],
    [String(ENTRY_BANK_ACCOUNT), t('entry.typeBank')],
    [String(ENTRY_SCRIPT), t('entry.typeScript')],
    [String(ENTRY_MCP), t('mcp.server')],
  ];
  const selected = vaultIds ?? [];
  const vaultSummary = selected.length === 0 ? t('vault.filterAll')
    : (selected.length === 1 && vaults.find(([id]) => id === selected[0])?.[1]) || t('vault.filterSelected', { count: selected.length });
  const typeNames = typeOptions.filter(([id]) => types.includes(id)).map(([, name]) => name).join(', ');
  const typeLabel = typeNames ? `${t('entry.type')}: ${typeNames}` : t('entry.type');

  return <div className="grant-list-controls vault-filters">
    <FilterSelect multiple aria-label={t('vault.filterLabel')} searchLabel={t('vault.filterSearch')} searchEmpty={t('vault.filterNoMatch')} summary={vaultSummary}
      value={selected} onValueChange={value => onVaultIds(value.length === 0 ? null : value)}>
      <option value="">{t('vault.filterAll')}</option>
      {vaults.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </FilterSelect>
    <FilterSelect multiple aria-label={typeLabel} value={types} onValueChange={onTypes}
      trigger={<span className="vault-type-trigger" data-active={types.length > 0} title={typeLabel}>
        <ListFilter size={16} strokeWidth={1.75} aria-hidden="true" />
        {types.length > 0 ? <span className="vault-type-count">{types.length}</span> : null}
      </span>}>
      <option value="">{t('vault.typeAll')}</option>
      {typeOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </FilterSelect>
  </div>;
}
