// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChipOverflowRow } from "./ChipOverflowRow";

const CHIP_WIDTH = 100;
const ROW_WIDTH = 250;

class FakeResizeObserver {
  static created = 0;
  constructor(_callback: ResizeObserverCallback) {
    FakeResizeObserver.created++;
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let measurements = 0;

beforeEach(() => {
  FakeResizeObserver.created = 0;
  measurements = 0;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => {
    measurements++;
    return { width: CHIP_WIDTH, height: 20, top: 0, left: 0, right: CHIP_WIDTH, bottom: 20, x: 0, y: 0, toJSON: () => ({}) };
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(ROW_WIDTH);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const nextFrame = (): Promise<void> =>
  act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

function Row({ chips }: { chips: readonly string[] }): React.JSX.Element {
  return (
    <ChipOverflowRow className="audit-chips">
      {chips.map((chip) => <span key={chip}>{chip}</span>)}
    </ChipOverflowRow>
  );
}

describe("ChipOverflowRow", () => {
  it("collapses the chips that do not fit behind a toggle", async () => {
    render(<Row chips={["a", "b", "c", "d"]} />);
    await nextFrame();

    expect(screen.getByRole("button", { name: "Show 2 more" })).toHaveTextContent("+2");
    expect(screen.getByText("c")).not.toBeVisible();
    expect(screen.getByText("b")).toBeVisible();
  });

  it("does not re-measure or re-observe when the parent re-renders with the same chips", async () => {
    let rerender = (): void => {};
    function Parent(): React.JSX.Element {
      const [, setTick] = useState(0);
      rerender = () => setTick((tick) => tick + 1);
      return <Row chips={["a", "b", "c", "d"]} />;
    }
    render(<Parent />);
    // The first frame inserts the "+N" toggle, which the second frame re-measures once.
    await nextFrame();
    await nextFrame();
    const observersAfterMount = FakeResizeObserver.created;
    const measurementsAfterMount = measurements;

    for (let i = 0; i < 5; i++) act(() => rerender());
    await nextFrame();

    expect(FakeResizeObserver.created).toBe(observersAfterMount);
    expect(measurements).toBe(measurementsAfterMount);
  });

  it("measures rows mounted together in one batch", async () => {
    render(<>{["one", "two", "three"].map((row) => <Row key={row} chips={[`${row}-a`, `${row}-b`, `${row}-c`, `${row}-d`]} />)}</>);
    expect(measurements).toBe(0);

    await nextFrame();

    expect(screen.getAllByRole("button", { name: "Show 2 more" })).toHaveLength(3);
  });

  it("re-measures when the chips change", async () => {
    const { rerender } = render(<Row chips={["a", "b", "c", "d"]} />);
    await nextFrame();
    expect(screen.getByRole("button", { name: "Show 2 more" })).toBeInTheDocument();

    await act(async () => rerender(<Row chips={["a"]} />));
    await nextFrame();

    expect(screen.queryByRole("button", { name: /Show \d+ more/ })).not.toBeInTheDocument();
    expect(screen.getByText("a")).toBeVisible();
  });
});
