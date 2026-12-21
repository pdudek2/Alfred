import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import "./column-resize-handle.css";

const KEY_STEP = 16;

export type ColumnResizeHandleProps = {
  label: string;
  /** The edge the handle sits on: dragging it outward widens the column, or for "top" raises the row. */
  edge: "left" | "right" | "top";
  /** The custom property on `.desktop-frame` that sizes the column or row. */
  cssVariable: string;
  /** null while the column sizes itself in CSS; the handle then works from the width it shows. */
  width: number | null;
  min: number;
  max: number;
  /** The width a double click goes back to, or `onReset` when the column sizes itself. */
  initial: number | null;
  /** The widest the column can be in the window as it is now, below `max`. */
  room?: (handle: HTMLElement) => number;
  onChange: (width: number) => void;
  onReset?: () => void;
};

export function ColumnResizeHandle({ label, edge, cssVariable, width: set, min, max, initial, room, onChange, onReset }: ColumnResizeHandleProps) {
  const drag = useRef<{ startAt: number; start: number; width: number; max: number } | null>(null);
  const handleRef = useRef<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  useEffect(() => {
    const column = handleRef.current?.parentElement;
    if (set !== null || !column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setMeasured(Math.round(entry!.contentRect.width)));
    observer.observe(column);
    return () => observer.disconnect();
  }, [set]);
  const width = set ?? measured ?? min;
  const outward = edge === "right" ? 1 : -1;
  const vertical = edge === "top";
  const pointerAt = (event: PointerEvent) => (vertical ? event.clientY : event.clientX);
  const widest = (handle: HTMLElement) => Math.max(min, Math.min(max, Math.floor(room?.(handle) ?? max)));
  // The measured width can trail the layout by a frame, so a drag or a key starts from the column itself.
  const shownWidth = (handle: HTMLElement) =>
    Math.min(set ?? Math.round(handle.parentElement!.getBoundingClientRect().width), widest(handle));
  const clamp = (next: number, upTo: number) => Math.min(upTo, Math.max(min, Math.round(next)));
  const frame = (element: Element) => element.closest<HTMLElement>(".desktop-frame");

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // Chromium can start a native drag on the session row that expands under the original press.
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    // A page frame under the pointer would take the moves for itself.
    frame(event.currentTarget)?.classList.add("column-resizing");
    const start = shownWidth(event.currentTarget);
    drag.current = { startAt: pointerAt(event), start, width: start, max: widest(event.currentTarget) };
  };
  // The column moves directly during a drag: rendering the whole app on every pointer move would stall the terminals.
  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current.width = clamp(drag.current.start + (pointerAt(event) - drag.current.startAt) * outward, drag.current.max);
    frame(event.currentTarget)?.style.setProperty(cssVariable, `${drag.current.width}px`);
  };
  const handleDragEnd = (event: PointerEvent<HTMLDivElement>) => {
    frame(event.currentTarget)?.classList.remove("column-resizing");
    const dragged = drag.current?.width;
    drag.current = null;
    // Compared with the stored width: a measured one already follows the drag.
    if (dragged !== undefined && dragged !== set) onChange(dragged);
    else if (set === null) frame(event.currentTarget)?.style.removeProperty(cssVariable);
    else frame(event.currentTarget)?.style.setProperty(cssVariable, `${set}px`);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const upTo = widest(event.currentTarget);
    const shown = shownWidth(event.currentTarget);
    const steps: Record<string, number> = vertical
      ? { ArrowUp: shown + KEY_STEP, ArrowDown: shown - KEY_STEP, Home: min, End: upTo }
      : { ArrowLeft: shown - KEY_STEP * outward, ArrowRight: shown + KEY_STEP * outward, Home: min, End: upTo };
    const next = steps[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onChange(clamp(next, upTo));
  };

  return (
    <div
      ref={handleRef}
      className={`column-resize-handle edge-${edge}`}
      role="separator"
      aria-label={label}
      aria-orientation={vertical ? "horizontal" : "vertical"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      onDoubleClick={() => (initial === null ? onReset?.() : onChange(initial))}
      onKeyDown={handleKeyDown}
      onLostPointerCapture={handleDragEnd}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerMove}
    />
  );
}
