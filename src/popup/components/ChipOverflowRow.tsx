import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { PopupIcon } from './PopupIcon';

const MORE_WIDTH = 32;

/** One line of chips; the rest collapse behind a "+N" toggle, as on mobile. */
export function ChipOverflowRow({ className, children }: { className: string; children: ReactNode }): React.JSX.Element {
  const { t } = useI18n();
  const rowRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(0);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return undefined;
    // Chips are measured in the DOM because their width depends on font, locale and truncation.
    const fit = (): void => {
      const chips = [...row.children].filter(
        (child): child is HTMLElement => child instanceof HTMLElement && !child.hasAttribute('data-chip-more'),
      );
      chips.forEach((chip) => { chip.style.display = ''; chip.style.maxWidth = ''; chip.style.overflow = ''; });
      // Measure natural widths in wrap mode, where a long chip cannot shrink below its content.
      row.style.flexWrap = 'wrap';
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const widths = chips.map((chip) => chip.getBoundingClientRect().width);
      row.style.flexWrap = '';
      const needed = (count: number): number =>
        widths.slice(0, count).reduce((sum, width) => sum + width, 0) + gap * (count - 1);
      let visible = chips.length;
      while (visible > 1 && needed(visible) + (visible < chips.length ? MORE_WIDTH + gap : 0) > row.clientWidth) {
        visible--;
      }
      if (!expanded) chips.slice(visible).forEach((chip) => { chip.style.display = 'none'; });
      // A lone wide chip is clipped so the "+N" toggle always stays reachable.
      if (!expanded && visible < chips.length && needed(1) + MORE_WIDTH + gap > row.clientWidth) {
        chips[0].style.maxWidth = `${Math.max(0, row.clientWidth - MORE_WIDTH - gap)}px`;
        chips[0].style.overflow = 'hidden';
      }
      setOverflow(chips.length - visible);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    return () => observer.disconnect();
  });

  return (
    <div ref={rowRef} className={className} data-expanded={expanded}>
      {children}
      {overflow > 0 ? (
        <button
          type="button"
          className="chip-overflow-toggle"
          data-chip-more=""
          aria-expanded={expanded}
          aria-label={expanded ? t('audit.chips.less') : t('audit.chips.more', { count: overflow })}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? <PopupIcon name="expand" /> : `+${overflow}`}
        </button>
      ) : null}
    </div>
  );
}
