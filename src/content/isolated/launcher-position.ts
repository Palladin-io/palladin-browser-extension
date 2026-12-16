const CONTROL_GAP = 4;
const MAX_CONTROL_WIDTH = 96;
const MAX_CONTROLS = 3;

/** Left edge of a launcher at the trailing end of a field, kept clear of the page's own controls there, e.g. a password eye. */
export function trailingLauncherLeft(input: HTMLInputElement, width: number, edgeGap: number): number {
  const rect = input.getBoundingClientRect();
  const edge = rect.right - width - edgeGap;
  const middle = rect.top + rect.height / 2;
  const inset = width / 2 - 1;
  let left = edge;
  for (let moved = 0; moved < MAX_CONTROLS; moved += 1) {
    const center = left + width / 2;
    const covered = [center - inset, center, center + inset]
      .flatMap(x => [middle - inset, middle, middle + inset].flatMap(y => pageControlsAbove(input, x, y)))
      .map(control => control.getBoundingClientRect())
      .filter(control => control.width > 0 && control.width <= MAX_CONTROL_WIDTH);
    if (covered.length === 0) return left;
    left = Math.min(...covered.map(control => control.left)) - width - CONTROL_GAP;
    // A field too narrow for both keeps the standard position.
    if (left < rect.left) return edge;
  }
  return left;
}

function pageControlsAbove(input: HTMLInputElement, x: number, y: number): Element[] {
  const root = input.getRootNode() as Document | ShadowRoot;
  // jsdom has no hit testing.
  if (typeof root.elementsFromPoint !== "function") return [];
  const hits = root.elementsFromPoint(x, y);
  return hits.slice(0, Math.max(0, hits.indexOf(input)))
    .filter(hit => hit.localName !== "palladin-autofill" && !hit.contains(input));
}
