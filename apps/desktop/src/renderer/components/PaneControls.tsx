import { useEffect, useRef, useState, type CSSProperties, type DragEvent, type PointerEvent } from "react";
import { paneRatio, type PaneLayout } from "../../shared/pane-layout";
import { placePane, type DropZone } from "../pane-layout";

const MIME = "application/x-alfred-session";
let source: string | null = null;

export function startPaneDrag(event: DragEvent, id: string) {
  source = id;
  event.dataTransfer.setData(MIME, id);
  event.dataTransfer.effectAllowed = "move";
}

function tracks(ratio: number, rows = false) {
  const minimum = rows ? "0" : "min(49%, 275px)";
  // When one track hits its minimum, a sibling below 1fr takes only part of the remaining space.
  const first = ratio * 100;
  return `minmax(${minimum}, ${first}fr) 1px minmax(${minimum}, ${100 - first}fr)`;
}

export function paneGrid(layout: PaneLayout | undefined): CSSProperties {
  if (!layout || layout.maximized || layout.ids.length === 1) return {};
  return {
    ...(!layout.stacked && { gridTemplateColumns: tracks(layout.x) }),
    ...((layout.stacked || layout.ids.length > 2) && { "--deck-rows": tracks(layout.y, true) }),
  } as CSSProperties;
}

type PaneActions = { layout: PaneLayout; update: (next: PaneLayout) => void };

export function PaneDivider({ layout, update, axis }: PaneActions & { axis: "x" | "y" }) {
  const horizontal = axis === "y";
  const first = horizontal ? "ArrowUp" : "ArrowLeft";
  const last = horizontal ? "ArrowDown" : "ArrowRight";
  const pending = useRef<number | null>(null);
  const resize = (value: number) => update({ ...layout, [axis]: paneRatio(value) });
  const position = (event: PointerEvent<HTMLDivElement>) => {
    if (pending.current === null || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const grid = event.currentTarget.parentElement!;
    const box = grid.getBoundingClientRect();
    const bottom = grid.querySelector(".shell-drawer-head")?.getBoundingClientRect().top ?? box.bottom;
    const span = horizontal ? bottom - box.top : box.width;
    if (span <= 0) return;
    const min = Math.min(.5, (horizontal ? 145 : 275) / span);
    const ratio = horizontal ? (event.clientY - box.top) / span : (event.clientX - box.left) / span;
    const next = paneRatio(Math.min(1 - min, Math.max(min, ratio)));
    if (horizontal) grid.style.setProperty("--deck-rows", tracks(next, true));
    else grid.style.gridTemplateColumns = tracks(next);
    pending.current = next;
  };
  return (
    <div role="separator" aria-label={horizontal ? "Resize rows" : "Resize columns"} tabIndex={0}
      className={"pane-divider pane-divider-" + axis}
      aria-orientation={horizontal ? "horizontal" : "vertical"}
      aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(100 * layout[axis])}
      onDoubleClick={() => resize(.5)}
      onKeyDown={event => {
        if (event.key !== first && event.key !== last) return;
        event.preventDefault();
        event.stopPropagation();
        resize(layout[axis] + (event.key === first ? -.05 : .05));
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        pending.current = layout[axis];
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={position}
      onPointerUp={position}
      onLostPointerCapture={event => {
        const grid = event.currentTarget.parentElement;
        if (!grid || pending.current === null) return;
        const ratio = pending.current;
        pending.current = null;
        resize(ratio);
      }}
    />
  );
}

function dropPlan(event: DragEvent, layout: PaneLayout, id: string) {
  const tile = (event.target as Element).closest<HTMLElement>(".terminal-tile");
  const target = tile?.dataset.sessionId;
  if (!target || !tile || !layout.ids.includes(target) || id === target) return;
  const box = tile.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width;
  const y = (event.clientY - box.top) / box.height;
  const center = x > .26 && x < .74 && y > .26 && y < .74;
  const swap = layout.ids.includes(id);
  const zone: DropZone = center || swap ? "center" : layout.ids.length > 1 || Math.abs(y - .5) > Math.abs(x - .5)
    ? y > .5 ? "bottom" : "top" : x > .5 ? "right" : "left";
  if (center && !swap && tile.classList.contains("session-failed")) return;
  const next = placePane(layout, id, target, zone);
  const label = swap ? "Swap panes" : zone === "center" ? "Replace pane" : "Open here";
  return next ? { next, label } : undefined;
}

export function usePaneDrop(layout: PaneLayout | undefined, apply?: (next: PaneLayout) => void) {
  const [hint, setHint] = useState<{ next: PaneLayout; label: string }>();
  useEffect(() => {
    const clear = () => { source = null; setHint(undefined); };
    window.addEventListener("dragend", clear);
    window.addEventListener("drop", clear);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("drop", clear);
    };
  }, []);
  const plan = (event: DragEvent) => layout && source && event.dataTransfer.types.includes(MIME)
    ? dropPlan(event, layout, source) : undefined;
  const handlers = {
    onDragOver(event: DragEvent) {
      if (!event.dataTransfer.types.includes(MIME)) return;
      event.preventDefault();
      const result = plan(event);
      event.dataTransfer.dropEffect = result ? "move" : "none";
      setHint(result);
    },
    onDragLeave(event: DragEvent) {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHint(undefined);
    },
    onDrop(event: DragEvent) {
      const result = plan(event);
      setHint(undefined);
      if (!result || event.dataTransfer.getData(MIME) !== source) return;
      event.preventDefault();
      apply?.(result.next);
    },
  };
  const preview = hint && (
    <div className="pane-drop-plan" aria-hidden="true" data-count={hint.next.ids.length}
      data-stacked={hint.next.stacked || undefined} style={paneGrid(hint.next)}>
      <div data-pane={paneSide(hint.next, hint.next.focus)}>{hint.label}</div>
    </div>
  );
  return { handlers, preview };
}

export function paneSide(layout: PaneLayout, id: string) {
  if (layout.maximized) return "full";
  return ["left", "right", "third", "fourth"][layout.ids.indexOf(id)]!;
}
