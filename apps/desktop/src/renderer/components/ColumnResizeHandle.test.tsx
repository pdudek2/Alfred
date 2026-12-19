import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ColumnResizeHandle } from "./ColumnResizeHandle";

afterEach(() => vi.unstubAllGlobals());

it("steps from the width the column shows when the last measurement is out of date", () => {
  vi.stubGlobal("ResizeObserver", class {
    constructor(private readonly report: (entries: { contentRect: { width: number } }[]) => void) {}
    observe() { this.report([{ contentRect: { width: 566 } }]); }
    disconnect() {}
  });
  const onChange = vi.fn();
  render(
    <div data-testid="column">
      <ColumnResizeHandle label="Resize page" edge="left" cssVariable="--page-width" width={null} min={360} max={1400} initial={null} onChange={onChange} />
    </div>,
  );
  vi.spyOn(screen.getByTestId("column"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 491, 800));

  fireEvent.keyDown(screen.getByRole("separator", { name: "Resize page" }), { key: "ArrowLeft" });

  expect(onChange).toHaveBeenCalledWith(507);
});
