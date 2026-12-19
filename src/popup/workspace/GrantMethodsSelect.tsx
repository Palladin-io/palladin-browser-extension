import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { PopupIcon } from '../components/PopupIcon';
import { useI18n, type TranslationKey } from '../i18n';

// Grant method bits in display order, from the Palladin extension to Direct (get).
const CHANNELS = [4, 2, 8, 16, 1] as const;
const ALL_CHANNELS = 31;
type Channel = (typeof CHANNELS)[number];
const CHANNEL_TEXT: Record<Channel, { label: TranslationKey; description: TranslationKey }> = {
  4: { label: 'grant.inject', description: 'grant.injectDesc' },
  2: { label: 'grant.exec', description: 'grant.execDesc' },
  8: { label: 'grant.hermes', description: 'grant.hermesDesc' },
  16: { label: 'grant.playwright', description: 'grant.playwrightDesc' },
  1: { label: 'grant.get', description: 'grant.getDesc' },
};

function scrollParent(node: HTMLElement): Element {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const { overflowY } = getComputedStyle(element);
    if ((overflowY === 'auto' || overflowY === 'scroll') && element.scrollHeight > element.clientHeight) return element;
  }
  return document.scrollingElement ?? document.documentElement;
}

// Centres the open list in its scroll container when it does not fit, and scrolls back on close.
function useRevealWhileOpen(open: boolean, trigger: RefObject<HTMLElement | null>, list: RefObject<HTMLElement | null>) {
  const restore = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      restore.current?.();
      restore.current = null;
      return;
    }
    if (!trigger.current || !list.current) return;
    const scroller = scrollParent(list.current);
    const isPage = scroller === document.scrollingElement || scroller === document.documentElement;
    const view = isPage ? { top: 0, bottom: window.innerHeight } : scroller.getBoundingClientRect();
    const top = trigger.current.getBoundingClientRect().top;
    const bottom = list.current.getBoundingClientRect().bottom;
    if (top >= view.top && bottom <= view.bottom) return;
    const previous = scroller.scrollTop;
    const behavior: ScrollBehavior = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    scroller.scrollBy({ top: (top + bottom) / 2 - (view.top + view.bottom) / 2, behavior });
    restore.current = () => scroller.scrollTo({ top: previous, behavior });
  }, [open, trigger, list]);
}

export function GrantMethodsSelect({ requested, value, disabled, onChange }: {
  requested: number;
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
  useRevealWhileOpen(expanded, trigger, list);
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
  const allSelected = requested !== 0 && (value & requested) === requested;
  const summary = allSelected && requested === ALL_CHANNELS
    ? t('grant.allChannels')
    : CHANNELS.filter(bit => value & bit).map(bit => t(CHANNEL_TEXT[bit].label)).join(', ');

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
    {expanded ? <div className="filter-options grant-methods-options" id={id} ref={list} role="listbox"
      aria-label={t('grant.methods')} aria-multiselectable>
      {option('all', allSelected, t('grant.allChannels'),
        t(requested === ALL_CHANNELS ? 'grant.allChannelsDesc' : 'grant.allRequestedDesc'),
        () => onChange(allSelected ? 0 : requested), requested === 0)}
      {CHANNELS.map(bit => option(String(bit), !!(value & bit),
        <>
          {t(CHANNEL_TEXT[bit].label)}
          {bit === 1 ? <span className="grant-direct-warning"><PopupIcon name="warning" /></span> : null}
        </>,
        t(CHANNEL_TEXT[bit].description),
        () => onChange(value & bit ? value & ~bit : value | bit),
        !(requested & bit)))}
    </div> : null}
  </div>;
}
