import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import type { WorkspaceClient } from '../workspace/client';
import { revealAlert } from './reveal-alert';
import { SuppliedText } from './SuppliedText';

// Private-use sentinel so the translated sentence can place the isolated Agent name anywhere.
const AGENT_TOKEN = '\uE001';

/** The Agent a member gave access to now names another key; the member has to end that access first. */
export function McpRecipientChanged({ client, agentId }: { client: WorkspaceClient; agentId: string }): React.JSX.Element {
  const { t } = useI18n();
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    client.agents([agentId]).then(agents => { if (active) setName(agents.find(agent => agent.agentId === agentId)?.name ?? null); }).catch(() => undefined);
    return () => { active = false; };
  }, [client, agentId]);
  const shown = name ?? `${agentId.slice(0, 8)}…${agentId.slice(-6)}`;
  return (
    <p ref={revealAlert} className="entry-status vault-error" role="alert">
      {t('mcp.recipientChanged', { agent: AGENT_TOKEN }).split(AGENT_TOKEN).flatMap((part, index) => index ? [<SuppliedText key={index}>{shown}</SuppliedText>, part] : [part])}
    </p>
  );
}
