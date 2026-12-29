import { EntryGlyph, isEntryGlyph } from "./EntryGlyph";
import { PopupIcon } from "./PopupIcon";
import { useState } from "react";
import { usePublicAssetImage } from "./PublicAssetImages";

import {
  ENTRY_TYPE_BANK_ACCOUNT,
  ENTRY_TYPE_CREDENTIAL,
  ENTRY_TYPE_CREDIT_CARD,
  ENTRY_TYPE_KEY,
  ENTRY_TYPE_PASSKEY,
  ENTRY_TYPE_MCP,
  ENTRY_TYPE_UNSUPPORTED,
  type EntryTypeCode,
} from "../../background/vault/entry-metadata";

export interface EntryIconProps {
  name: string;
  type: EntryTypeCode;
  icon?: string;
  color?: string;
}

export function EntryIcon({ name, type, icon, color }: EntryIconProps): React.JSX.Element {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const imageUrl = usePublicAssetImage(icon);
  const style = color ? { color, borderColor: color } : undefined;
  const label = name.trim() || "Entry";

  return (
    <span className="entry-icon" style={style} aria-hidden="true" title={label}>
      {imageUrl !== null && failedUrl !== imageUrl ? (
        <img
          className="entry-icon-image"
          src={imageUrl}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(imageUrl)}
        />
      ) : (
        icon && isEntryGlyph(icon) ? <EntryGlyph name={icon} /> : <TypeIcon type={type} />
      )}
    </span>
  );
}

function TypeIcon({ type }: { readonly type: EntryTypeCode }): React.JSX.Element | null {
  if (type === ENTRY_TYPE_MCP) return <EntryGlyph name="dns" />;
  const name = type === ENTRY_TYPE_CREDENTIAL ? 'key'
    : type === ENTRY_TYPE_KEY ? 'terminal'
    : type === ENTRY_TYPE_CREDIT_CARD ? 'card'
    : type === ENTRY_TYPE_BANK_ACCOUNT ? 'bank'
    : type === ENTRY_TYPE_PASSKEY ? 'passkey'
    : type === ENTRY_TYPE_UNSUPPORTED ? 'unsupported' : 'script';
  return <PopupIcon name={name} />;
}
