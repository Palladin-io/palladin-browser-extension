import { useI18n, type TranslationKey } from '../i18n';
import { McpRecipientChanged } from '../mcp/McpRecipientChanged';
import { WorkspaceClientError, type WorkspaceClient } from '../workspace/client';

const MESSAGES: Record<string, TranslationKey> = {
  conflict: 'entry.changedMeanwhile', 'older-data': 'mcp.olderData', forbidden: 'entry.editForbidden',
  'edit-in-panel': 'entry.editInPanel', 'used-by-mcp': 'submission.usedByMcp', locked: 'workspace.locked',
};

/** Why an Entry could not be opened for editing or saved. */
export function EntryEditError({ client, error, fallback }: {
  readonly client: WorkspaceClient; readonly error: unknown; readonly fallback: TranslationKey;
}): React.JSX.Element {
  const { t } = useI18n();
  if (error instanceof WorkspaceClientError && error.code === 'recipient-changed' && error.agentId) return <McpRecipientChanged client={client} agentId={error.agentId} />;
  return <p className="entry-status vault-error" role="alert">{t((error instanceof WorkspaceClientError && MESSAGES[error.code]) || fallback)}</p>;
}
