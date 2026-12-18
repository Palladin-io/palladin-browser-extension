import type { EntryMetadata } from '../../background/vault/entry-metadata';
import { EntryIcon } from '../components/EntryIcon';
import { useI18n } from '../i18n';
import { SuppliedText } from './SuppliedText';

export function McpServerIcon({ entry }: { entry: EntryMetadata }): React.JSX.Element {
  return <EntryIcon name={entry.name} type={entry.type} {...(entry.icon ? { icon: entry.icon } : {})} {...(entry.color ? { color: entry.color } : {})} />;
}

export function McpServerRow({ entry, selected, needsReconnect, onSelect }: {
  entry: EntryMetadata;
  selected: boolean;
  needsReconnect: boolean;
  onSelect?: ((entry: EntryMetadata) => void) | undefined;
}): React.JSX.Element {
  const { t } = useI18n();
  const vault = t('vault.vaultName', { name: entry.vaultName });
  return (
    <div className="entry-row">
      <button type="button" className="entry-head" aria-pressed={selected} onClick={() => onSelect?.(entry)}>
        <McpServerIcon entry={entry} />
        <span className="entry-text">
          <span className="entry-name"><SuppliedText>{entry.name}</SuppliedText></span>
          <span className="entry-sub grant-list-resource"><small title={entry.host ? `${entry.host} · ${vault}` : vault}>{entry.host ?? vault}</small>{needsReconnect ? <span className="grant-status" data-status="revoked">{t('mcp.reconnect')}</span> : null}</span>
        </span>
      </button>
    </div>
  );
}
