import { useEffect, useState } from 'react';
import { MCP_SCOPE_KINDS, type McpScope, type McpToolView } from '../../shared/workspace/mcp';
import type { WorkspaceClient } from '../workspace/client';
import { Button } from '../components/Button';
import { FilterSelect } from '../components/FilterSelect';
import { LoadingSkeleton } from '../components/LoadingSkeleton';
import { useI18n } from '../i18n';
import { McpOlderDataNotice } from './McpOlderDataNotice';

interface Loaded { host: string; olderThanSeen: boolean; tools: McpToolView[]; scope: McpScope }

/** Changes the tool scope of an active MCP access; the Agent, expiry and use count stay the same. */
export function McpGrantScopeForm({ client, vaultId, entryId, grantId, onChanged }: {
  client: WorkspaceClient;
  vaultId: string;
  entryId: string;
  grantId: string;
  onChanged(): void;
}): React.JSX.Element | null {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [scope, setScope] = useState<McpScope | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    Promise.all([
      client.send({ type: 'workspace/mcp-server', vaultId, entryId }),
      client.send({ type: 'workspace/mcp-grant-scope-view', vaultId, entryId, grantId }),
    ]).then(([server, view]) => {
      if (!active) return;
      setLoaded({ host: hostOf(server.url), olderThanSeen: server.olderThanSeen, tools: server.tools ?? [], scope: view.scope });
      setScope(view.scope);
    }).catch(() => { if (active) setUnavailable(true); });
    return () => { active = false; };
  }, [client, vaultId, entryId, grantId]);
  if (unavailable) return null;
  if (!loaded || !scope) return <LoadingSkeleton />;
  const { tools, olderThanSeen } = loaded;
  async function save() {
    if (!scope) return;
    setBusy(true); setFailed(false);
    try {
      await client.send({ type: 'workspace/mcp-grant-scope', vaultId, entryId, grantId, scope });
      setLoaded(current => current && { ...current, scope });
      onChanged();
    } catch { setFailed(true); } finally { setBusy(false); }
  }
  const valid = scope.kind !== 'selected' || scope.tools.length > 0;
  const unmarked = scope.kind === 'readWrite' ? tools.filter(tool => tool.access === 'unknown').length : 0;
  return (
    <form className="workspace-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy || olderThanSeen}>
        {loaded.host ? <div className="grant-control-section"><p className="field-label">{t('mcp.host')}</p><span className="detail-field-value">{loaded.host}</span></div> : null}
        <div className="grant-control-section">
          <label>
            {t('mcp.scope')}
            <FilterSelect floating aria-label={t('mcp.scope')} value={scope.kind} disabled={busy || olderThanSeen}
              onValueChange={value => setScope(value === 'selected'
                ? { kind: 'selected', tools: toolsInScope(tools, scope).map(tool => tool.name) }
                : { kind: value as Exclude<McpScope['kind'], 'selected'> })}>
              {MCP_SCOPE_KINDS.map(kind => <option key={kind} value={kind}>{t(`mcp.scope.${scopeLabel(kind, tools)}`)}</option>)}
            </FilterSelect>
          </label>
          {unmarked > 0 ? <p className="mcp-tool-count">{t(unmarked === 1 ? 'mcp.scope.unmarkedTool' : 'mcp.scope.unmarkedTools', { count: unmarked })}</p> : null}
          {scope.kind === 'selected' ? tools.map(tool => (
            <label key={tool.name} className="workspace-check">
              <input type="checkbox" checked={scope.tools.includes(tool.name)}
                onChange={event => setScope({ kind: 'selected', tools: event.target.checked ? [...scope.tools, tool.name] : scope.tools.filter(name => name !== tool.name) })} />
              {tool.name}
            </label>
          )) : null}
        </div>
      </fieldset>
      {olderThanSeen ? <McpOlderDataNotice /> : null}
      {failed ? <p className="entry-status vault-error" role="alert">{t('mcp.scopeChangeFailed')}</p> : null}
      <Button type="submit" variant="positive" block loading={busy} disabled={busy || olderThanSeen || !valid || scopeKey(scope) === scopeKey(loaded.scope)}>{t('common.save')}</Button>
    </form>
  );
}

/** Read & write lets unmarked tools through, so its label does not promise "no delete" then. */
function scopeLabel(kind: McpScope['kind'], tools: readonly McpToolView[]): McpScope['kind'] | 'readWriteUnmarked' {
  return kind === 'readWrite' && tools.some(tool => tool.access === 'unknown') ? 'readWriteUnmarked' : kind;
}

function toolsInScope(tools: readonly McpToolView[], scope: McpScope): McpToolView[] {
  if (scope.kind === 'selected') return tools.filter(tool => scope.tools.includes(tool.name));
  if (scope.kind === 'readOnly') return tools.filter(tool => tool.access === 'read');
  if (scope.kind === 'readWrite') return tools.filter(tool => tool.access !== 'destructive');
  return [...tools];
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return ''; }
}

function scopeKey(scope: McpScope): string {
  return scope.kind === 'selected' ? `selected:${[...scope.tools].sort().join(',')}` : scope.kind;
}
