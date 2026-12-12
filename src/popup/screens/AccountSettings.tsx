import { useState } from "react";

import { Button } from "../components/Button";
import { useI18n } from "../i18n";

export interface AccountSettingsProps {
  onRemoveAccount(): Promise<void>;
}

/** Sign-out keeps the Secret Key; this is the explicit action that deletes it. */
export function AccountSettings({ onRemoveAccount }: AccountSettingsProps): React.JSX.Element {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function remove(): Promise<void> {
    setBusy(true);
    setFailed(false);
    try {
      await onRemoveAccount();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <section className="account-settings">
      <p className="screen-subtitle">{t("settings.account.removeHint")}</p>
      {confirming ? <p className="settings-warning" role="note">{t("settings.account.removeConfirm")}</p> : null}
      <div className="settings-actions">
        {confirming ? (
          <>
            <Button variant="subtle" disabled={busy} onClick={() => { setConfirming(false); setFailed(false); }}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void remove()}>
              {t("settings.account.removeAction")}
            </Button>
          </>
        ) : (
          <Button variant="danger" onClick={() => setConfirming(true)}>
            {t("settings.account.remove")}
          </Button>
        )}
      </div>
      {failed ? <p className="entry-status vault-error" role="alert">{t("settings.account.removeError")}</p> : null}
    </section>
  );
}
