import { EntryIcon } from '../components/EntryIcon';
import { PopupIcon } from '../components/PopupIcon';
import { useI18n } from '../i18n';
import { ENTRY_TYPE_CHOICES, EntryTypeRail, type EntryTypeChoice } from './entry-type-picker';

/** Takes the place of the tabs while an entry is being added or edited; adding has the type list beside the form. */
export function EntryCreateHeader({ type, mcp, disabled, backDisabled, editing, editingName, onBack, onTypeChange }: {
  readonly type: EntryTypeChoice;
  /** Whether an MCP server can be chosen. */
  readonly mcp: boolean;
  readonly disabled: boolean;
  readonly backDisabled: boolean;
  /** A saved Entry keeps its type, so the type is shown instead of the list. */
  readonly editing?: boolean;
  /** A saved MCP server keeps its type, so its name is shown instead of the list. */
  readonly editingName?: string | undefined;
  readonly onBack?: (() => void) | undefined;
  onTypeChange(type: EntryTypeChoice): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const { code, label } = ENTRY_TYPE_CHOICES[type];
  const adding = !editing && editingName === undefined;
  return <>
    <div className="entry-create-header">
      {onBack ? <button type="button" className="link-btn" disabled={backDisabled} onClick={onBack}><PopupIcon name="back" />{t('common.back')}</button> : null}
      <h3>{t(adding ? 'vault.addEntryTab' : editing ? 'entry.edit' : 'mcp.edit')}</h3>
      {adding ? <strong className="entry-type-current">{t(label)}</strong>
        : editing ? <strong className="entry-type-option"><EntryIcon name={t(label)} type={code} />{t(label)}</strong>
        : <strong>{editingName}</strong>}
    </div>
    {adding ? <EntryTypeRail type={type} mcp={mcp} disabled={disabled} onSelect={onTypeChange} /> : null}
  </>;
}
