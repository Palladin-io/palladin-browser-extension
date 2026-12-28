import { Children, isValidElement, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { PopupIcon } from './PopupIcon';

interface FilterSelectBase {
  'aria-label': string;
  disabled?: boolean;
  floating?: boolean;
  /** Custom trigger content (e.g. a clickable chip); the option list is unchanged and opens leftwards. */
  trigger?: ReactNode;
  /** Replaces the selected option's own label in the default trigger. */
  summary?: string;
  /** Adds a search field pinned above the options. */
  searchLabel?: string;
  searchEmpty?: string;
  children: ReactNode;
}
type FilterSelectProps = FilterSelectBase & (
  | { multiple: true; value: string[]; onValueChange(value: string[]): void }
  | { multiple?: false; value: string; onValueChange(value: string): void }
);

export function FilterSelect(props: FilterSelectProps) {
  const { children, disabled, 'aria-label': label } = props;
  const selected = (candidate: string) => props.multiple ? (candidate === '' ? props.value.length === 0 : props.value.includes(candidate)) : props.value === candidate;
  function choose(candidate: string) {
    if (props.multiple) props.onValueChange(candidate === '' ? [] : props.value.includes(candidate) ? props.value.filter(item => item !== candidate) : [...props.value, candidate]);
    else { props.onValueChange(candidate); close(); }
  }
  const options = Children.toArray(children).filter(isValidElement<{ value: string; children: ReactNode; disabled?: boolean }>).map(option => option.props);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const shown = term ? options.filter(option => option.value !== '' && String(option.children).toLowerCase().includes(term)) : options;
  const [position, setPosition] = useState<CSSProperties>({});
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const choices = useRef<(HTMLButtonElement | null)[]>([]);
  const id = useId();
  const expanded = open && !disabled;
  useEffect(() => {
    if (!expanded) { setSearch(''); return; }
    const place = () => {
      if (!props.floating) return;
      const rect = trigger.current?.getBoundingClientRect(); if (!rect) return;
      const below = window.innerHeight - rect.bottom - 8;
      const above = below < 240 && rect.top > below;
      const left = props.trigger ? Math.max(8, rect.right - 180) : rect.left;
      const width = Math.min(Math.max(rect.width, props.trigger ? 180 : 160), window.innerWidth - left - 8);
      setPosition({ position: 'fixed', left, width, minWidth: width,
        maxWidth: window.innerWidth - left - 8, maxHeight: Math.min(240, Math.max(40, above ? rect.top - 8 : below)),
        top: above ? 'auto' : rect.bottom + 4, bottom: above ? window.innerHeight - rect.top + 4 : 'auto', zIndex: 100 });
    };
    place();
    if (props.floating) { window.addEventListener('resize', place); window.addEventListener('scroll', place, true); }
    const index = options.findIndex(option => selected(option.value) && !option.disabled);
    choices.current[index < 0 ? 0 : index]?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => { document.removeEventListener('pointerdown', dismiss); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [expanded, props.floating]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  function close() { setOpen(false); trigger.current?.focus(); }
  return <div className={props.trigger ? 'filter-select filter-select--chip' : 'filter-select'} ref={root} onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    if (!expanded && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) { event.preventDefault(); setOpen(true); }
  }}>
    <button type="button" role="combobox" aria-label={label} aria-expanded={expanded} aria-controls={id} aria-haspopup="listbox" disabled={disabled} ref={trigger} onClick={() => setOpen(current => !current)}>
      {props.trigger ?? <><span>{props.summary ?? (props.multiple && props.value.length > 1 ? `${label} (${props.value.length})` : options.find(option => selected(option.value))?.children)}</span><PopupIcon name="chevron" /></>}
    </button>
    {expanded ? <div className="filter-options" style={props.floating ? position : undefined}>
      {props.searchLabel ? <input className="filter-options-search" type="text" autoComplete="off" spellCheck={false} placeholder={props.searchLabel} aria-label={props.searchLabel} value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); choices.current[0]?.focus(); } }} /> : null}
      <div className="filter-options-list" id={id} role="listbox" aria-label={label} aria-multiselectable={props.multiple || undefined}>
      {shown.map((option, index) => <button type="button" role="option" tabIndex={-1} aria-selected={selected(option.value)} disabled={option.disabled} key={option.value}
        ref={node => { choices.current[index] = node; }} onClick={() => choose(option.value)}
        onKeyDown={event => {
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault(); event.stopPropagation();
          const enabled = choices.current.filter((node): node is HTMLButtonElement => !!node && !node.disabled);
          const current = enabled.indexOf(event.currentTarget);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
          enabled[next]?.focus();
        }}><span>{option.children}</span><PopupIcon name="check" /></button>)}
      </div>
      {term && shown.length === 0 ? <p className="filter-options-empty">{props.searchEmpty}</p> : null}
    </div> : null}
  </div>;
}
