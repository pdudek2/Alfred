import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ColumnResizeHandle } from "./ColumnResizeHandle";

afterEach(() => vi.unstubAllGlobals());

it("uses the displayed width and the release position even when measurements and pointer moves lag", () => {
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

  const handle = screen.getByRole("separator", { name: "Resize page" });
  fireEvent.keyDown(handle, { key: "ArrowLeft" });
  expect(onChange).toHaveBeenCalledWith(507);

  handle.setPointerCapture = vi.fn();
  fireEvent.pointerDown(handle, { pointerId: 1, clientX: 500, button: 0 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 486 });
  fireEvent.pointerUp(handle, { pointerId: 1, clientX: 444 });
  fireEvent.lostPointerCapture(handle, { pointerId: 1 });
  expect(onChange).toHaveBeenLastCalledWith(547);
});
