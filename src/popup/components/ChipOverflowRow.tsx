import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { PopupIcon } from './PopupIcon';

const MORE_WIDTH = 32;

interface Fit {
  reset(): void;
  measure(): void;
  apply(): void;
}

const queued = new Set<Fit>();
let frame = 0;

// Every row is reset, then measured, then written in one frame: measuring each row as it
// mounts forced a full-popup layout per row and froze the Logs tab while pages loaded.
function scheduleFit(fit: Fit): void {
  queued.add(fit);
  if (frame !== 0) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    const batch = [...queued];
    queued.clear();
    batch.forEach((item) => item.reset());
    batch.forEach((item) => item.measure());
    batch.forEach((item) => item.apply());
  });
}

/** One line of chips; the rest collapse behind a "+N" toggle, as on mobile. */
export function ChipOverflowRow({ className, children }: { className: string; children: ReactNode }): React.JSX.Element {
  const { t } = useI18n();
  const rowRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(0);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return undefined;
    let chips: HTMLElement[] = [];
    let widths: number[] = [];
    let gap = 0;
    let rowWidth = 0;
    // Chips are measured in the DOM because their width depends on font, locale and truncation.
    const fit: Fit = {
      reset() {
        chips = [...row.children].filter(
          (child): child is HTMLElement => child instanceof HTMLElement && !child.hasAttribute('data-chip-more'),
        );
        chips.forEach((chip) => { chip.style.display = ''; chip.style.maxWidth = ''; chip.style.overflow = ''; });
        // Measure natural widths in wrap mode, where a long chip cannot shrink below its content.
        row.style.flexWrap = 'wrap';
      },
      measure() {
        gap = parseFloat(getComputedStyle(row).columnGap) || 0;
        widths = chips.map((chip) => chip.getBoundingClientRect().width);
        rowWidth = row.clientWidth;
      },
      apply() {
        row.style.flexWrap = '';
        const needed = (count: number): number =>
          widths.slice(0, count).reduce((sum, width) => sum + width, 0) + gap * (count - 1);
        let visible = chips.length;
        while (visible > 1 && needed(visible) + (visible < chips.length ? MORE_WIDTH + gap : 0) > rowWidth) {
          visible--;
        }
        if (!expanded) chips.slice(visible).forEach((chip) => { chip.style.display = 'none'; });
        // A lone wide chip is clipped so the "+N" toggle always stays reachable.
        if (!expanded && visible < chips.length && needed(1) + MORE_WIDTH + gap > rowWidth) {
          chips[0].style.maxWidth = `${Math.max(0, rowWidth - MORE_WIDTH - gap)}px`;
          chips[0].style.overflow = 'hidden';
        }
        setOverflow(chips.length - visible);
      },
    };
    scheduleFit(fit);
    let observedWidth: number | null = null;
    const resize = new ResizeObserver((entries) => {
      const width = entries[entries.length - 1].contentRect.width;
      if (observedWidth !== null && width !== observedWidth) scheduleFit(fit);
      observedWidth = width;
    });
    resize.observe(row);
    const content = new MutationObserver(() => scheduleFit(fit));
    content.observe(row, { childList: true, subtree: true, characterData: true });
    return () => {
      queued.delete(fit);
      resize.disconnect();
      content.disconnect();
    };
  }, [expanded]);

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
