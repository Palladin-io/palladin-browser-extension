import { useI18n } from '../i18n';

/** No action on purpose: accepting an older revision could bring back an address or key the member replaced. */
export function McpOlderDataNotice(): React.JSX.Element {
  const { t } = useI18n();
  return (
    <div className="danger-notice" data-tone="warning" role="alert">
      <h3><span>{t('mcp.previousSession.title')}</span></h3>
      <p>{t('mcp.olderData')}</p>
    </div>
  );
}
