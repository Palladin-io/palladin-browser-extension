import { useMemo, useState } from 'react';
import { MCP_TOOL_CLASSIFICATIONS, type McpToolAccess, type McpToolClassification, type McpToolView } from '../../shared/workspace/mcp';
import { FilterSelect } from '../components/FilterSelect';
import { SearchBar } from '../components/SearchBar';
import { useI18n } from '../i18n';
import { plainText, SuppliedText } from './SuppliedText';

const ACCESS_ORDER: McpToolAccess[] = [...MCP_TOOL_CLASSIFICATIONS, 'unknown'];
const SERVER_LABEL = 'server';
// Short catalogs stay a plain list; search and the access filter appear when scanning gets hard.
const BROWSE_THRESHOLD = 8;

type Classify = (tool: McpToolView, access: McpToolClassification | null) => void;

// Reuses the neutral grant status chip; only the text carries the semantic colour (data-access).
export function McpAccessChip({ access }: { access: McpToolAccess }): React.JSX.Element {
  const { t } = useI18n();
  return <span className="grant-status" data-access={access}>{t(`mcp.access.${access}`)}</span>;
}

function McpToolRow({ tool, onClassify, disabled }: { tool: McpToolView; onClassify?: Classify | undefined; disabled: boolean }): React.JSX.Element {
  const { t } = useI18n();
  return (
    <div className="detail-field">
      <span><small><SuppliedText>{tool.name}</SuppliedText>{tool.recentChange
        ? <span className="grant-status" data-change={tool.recentChange}>{t(`mcp.recent.${tool.recentChange}`)}</span> : null}</small>
        {tool.description ? <span className="detail-field-value"><SuppliedText>{tool.description}</SuppliedText></span> : null}
        {tool.descriptionShortened ? <small className="mcp-shortened">{t('mcp.shortened')}</small> : null}</span>
      {onClassify ? (
        <span className="field-actions mcp-classify">
          {/* The chip itself opens the choice; restoring the server label is offered once a member changed it. */}
          <FilterSelect floating disabled={disabled} trigger={<McpAccessChip access={tool.access} />} aria-label={t('mcp.access.change', { tool: plainText(tool.name) })} value={tool.access}
            onValueChange={value => {
              if (value === SERVER_LABEL) onClassify(tool, null);
              else if (value !== tool.access) onClassify(tool, value as McpToolClassification);
            }}>
            {MCP_TOOL_CLASSIFICATIONS.map(value => <option key={value} value={value}>{t(`mcp.access.${value}`)}</option>)}
            {tool.classifiedByMember
              ? <option value={SERVER_LABEL}>{t('mcp.access.serverLabel', { access: t(`mcp.access.${tool.serverAccess}`) })}</option>
              : null}
          </FilterSelect>
        </span>
      ) : <McpAccessChip access={tool.access} />}
    </div>
  );
}

/** Titled tool card (Sign-in methods card geometry) with search, access filter and a shown/total count. */
export function McpToolBrowser({ tools, skippedToolCount, titleId, onClassify, disabled = false }: {
  tools: readonly McpToolView[];
  skippedToolCount: number;
  titleId: string;
  /** Absent for a member who may not change the tool policy. */
  onClassify?: Classify | undefined;
  disabled?: boolean;
}): React.JSX.Element {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [access, setAccess] = useState<string[]>([]);
  const shown = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return tools.filter(tool => (access.length === 0 || access.includes(tool.access))
      && (!needle || tool.name.toLocaleLowerCase().includes(needle) || tool.description.toLocaleLowerCase().includes(needle)));
  }, [tools, query, access]);
  const browsable = tools.length > BROWSE_THRESHOLD;
  return (
    <section className="detail-fields sign-in-methods mcp-section" aria-labelledby={titleId}>
      <div className="entry-custom-fields-header sign-in-methods-header">
        <h3 id={titleId}>{t('mcp.tools')}</h3>
        <span className="mcp-tool-count" aria-live="polite">{t('mcp.toolCount', { shown: shown.length, total: tools.length })}</span>
      </div>
      {browsable ? <div className="workspace-toolbar mcp-tool-toolbar">
        <FilterSelect multiple floating aria-label={t('mcp.accessFilter')} value={access} onValueChange={setAccess}>
          <option value="">{t('mcp.accessAll')}</option>
          {ACCESS_ORDER.map(value => <option key={value} value={value}>{t(`mcp.access.${value}`)}</option>)}
        </FilterSelect>
        <SearchBar value={query} onChange={setQuery} placeholder={t('mcp.searchTools')} />
      </div> : null}
      <div className={browsable ? 'mcp-tool-list' : undefined}>
        {shown.length
          ? shown.map(tool => <McpToolRow key={tool.name} tool={tool} onClassify={onClassify} disabled={disabled} />)
          : <p className="workspace-empty">{t('mcp.noTools')}</p>}
      </div>
      {/* Count only: the names of skipped tools are unverified text from the server. */}
      {skippedToolCount > 0 ? <div className="detail-field mcp-skipped"><small>{t(skippedToolCount === 1 ? 'mcp.skippedTool' : 'mcp.skippedTools', { count: skippedToolCount })}</small></div> : null}
    </section>
  );
}
