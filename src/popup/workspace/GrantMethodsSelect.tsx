import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from 'react';
import { PopupIcon } from '../components/PopupIcon';
import { useI18n, type TranslationKey } from '../i18n';
import { GRANT_CREDENTIAL_DELIVERY_METHODS, GRANT_METHODS } from '@palladin/crypto';

// Credential delivery channels in display order, from the Palladin extension to Direct (get).
const CHANNELS = [
  { bit: GRANT_METHODS.inject, label: 'grant.inject', description: 'grant.injectDesc' },
  { bit: GRANT_METHODS.exec, label: 'grant.exec', description: 'grant.execDesc' },
  { bit: GRANT_METHODS.hermes, label: 'grant.hermes', description: 'grant.hermesDesc' },
  { bit: GRANT_METHODS.playwright, label: 'grant.playwright', description: 'grant.playwrightDesc' },
  { bit: GRANT_METHODS.get, label: 'grant.get', description: 'grant.getDesc' },
] as const satisfies readonly { bit: number; label: TranslationKey; description: TranslationKey }[];

// Opens upwards whenever there is reasonable room above; never leaves the popup.
function useListPlacement(open: boolean, trigger: RefObject<HTMLElement | null>, list: RefObject<HTMLElement | null>) {
  const [style, setStyle] = useState<CSSProperties>({ position: 'fixed', visibility: 'hidden' });
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect || !list.current) return;
      const below = window.innerHeight - rect.bottom - 8;
      const above = rect.top - 8;
      const up = above >= Math.min(list.current.scrollHeight, 240) || above > below;
      setStyle({ position: 'fixed', left: rect.left, width: rect.width, maxHeight: up ? above : below, zIndex: 100,
        ...(up ? { top: 'auto', bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4, bottom: 'auto' }) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      setStyle({ position: 'fixed', visibility: 'hidden' });
    };
  }, [open, trigger, list]);
  return style;
}

export function GrantMethodsSelect({ requested, allowed, value, disabled, onChange }: {
  requested: number;
  /** Channels the approver may choose; the rest stay visible but disabled. */
  allowed: number;
  value: number;
  disabled?: boolean;
  onChange(value: number): void;
}): React.JSX.Element {
  const { t } = useI18n();
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const expanded = open && !disabled;
  const listStyle = useListPlacement(expanded, trigger, list);
  useEffect(() => {
    if (!expanded) return;
    list.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [expanded]);

  // "All" is the explicit requested mask, never an open-ended flag, so a later channel never widens the grant.
  const all = requested & allowed;
  const allSelected = all !== 0 && (value & all) === all;
  const summary = allSelected && all === GRANT_CREDENTIAL_DELIVERY_METHODS
    ? t('grant.allChannels')
    : CHANNELS.filter(({ bit }) => value & bit).map(({ label }) => t(label)).join(', ');

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const enabled = [...(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const current = enabled.indexOf(event.currentTarget);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
    enabled[next]?.focus();
  }

  function option(key: string, selected: boolean, label: React.ReactNode, description: string, toggle: () => void, unavailable = false) {
    return <button type="button" role="option" tabIndex={-1} key={key} aria-selected={selected} disabled={unavailable}
      onClick={toggle} onKeyDown={moveFocus}>
      <span className="grant-method-option-text">
        <span className="grant-method-option-label">{label}</span>
        <span className="grant-method-option-description">{description}</span>
      </span>
      <PopupIcon name="check" />
    </button>;
  }

  return <div className="filter-select grant-methods-select" ref={root}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={event => {
      if (event.key === 'Escape' && expanded) { event.preventDefault(); setOpen(false); trigger.current?.focus(); }
      if (!expanded && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); setOpen(true); }
    }}>
    <button type="button" role="combobox" aria-label={t('grant.methods')} aria-expanded={expanded} aria-controls={id}
      aria-haspopup="listbox" disabled={disabled} ref={trigger} onClick={() => setOpen(current => !current)}>
      <span className={summary ? undefined : 'grant-methods-placeholder'}>{summary || t('grant.methodsPlaceholder')}</span>
      <PopupIcon name="chevron" />
    </button>
    {expanded ? <div className="filter-options grant-methods-options" id={id} ref={list} role="listbox" style={listStyle}
      aria-label={t('grant.methods')} aria-multiselectable>
      {option('all', allSelected, t('grant.allChannels'),
        t(all === GRANT_CREDENTIAL_DELIVERY_METHODS ? 'grant.allChannelsDesc' : 'grant.allRequestedDesc'),
        () => onChange(allSelected ? 0 : all), all === 0)}
      {CHANNELS.map(({ bit, label, description }) => option(String(bit), !!(value & bit),
        <>
          {t(label)}
          {bit === GRANT_METHODS.get ? <span className="grant-direct-warning"><PopupIcon name="warning" /></span> : null}
          {requested & bit ? <span className="grant-status">{t('grant.requestedChannel')}</span> : null}
        </>,
        t(description),
        () => onChange(value & bit ? value & ~bit : value | bit),
        !(allowed & bit)))}
    </div> : null}
  </div>;
}
