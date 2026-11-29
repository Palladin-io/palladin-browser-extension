import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { PopupIcon } from './PopupIcon';

const MORE_WIDTH = 32;

/** One line of chips; the rest collapse behind a "+N" toggle, as on mobile. `trailing` always stays visible after it. */
export function ChipOverflowRow({ className, children, trailing }: { className: string; children: ReactNode; trailing?: ReactNode }): React.JSX.Element {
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
        (child): child is HTMLElement => child instanceof HTMLElement && !child.hasAttribute('data-chip-more') && !child.hasAttribute('data-chip-trailing'),
      );
      chips.forEach((chip) => { chip.style.display = ''; });
      // Measure natural widths in wrap mode, where a long chip cannot shrink below its content.
      row.style.flexWrap = 'wrap';
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const widths = chips.map((chip) => chip.getBoundingClientRect().width);
      const trailingEl = row.querySelector<HTMLElement>(':scope > [data-chip-trailing]');
      const reserved = trailingEl ? trailingEl.getBoundingClientRect().width + gap : 0;
      row.style.flexWrap = '';
      const needed = (count: number): number =>
        widths.slice(0, count).reduce((sum, width) => sum + width, 0) + gap * (count - 1);
      let visible = chips.length;
      while (visible > 1 && needed(visible) + (visible < chips.length ? MORE_WIDTH + gap : 0) > row.clientWidth - reserved) {
        visible--;
      }
      if (!expanded) chips.slice(visible).forEach((chip) => { chip.style.display = 'none'; });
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
      {trailing ? <div className="chip-overflow-trailing" data-chip-trailing="">{trailing}</div> : null}
    </div>
  );
}
