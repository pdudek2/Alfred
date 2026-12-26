import { MAX_PANES, readPaneLayout, type PaneLayout } from "../shared/pane-layout";
import type { SessionTile } from "./session-state";

export function singlePane(id: string): PaneLayout {
  return { ids: [id], focus: id, pinned: [], x: .5, y: .5, stacked: false, maximized: false };
}

export function retainPanes(layout: PaneLayout, keep: (id: string) => boolean): PaneLayout | null {
  if (layout.ids.every(keep)) return layout;
  return readPaneLayout(layout.ids.filter(id => !keep(id)).reduce(closeGap, layout));
}

/** The panes that stay keep their side of the window. */
function closeGap(layout: PaneLayout, gone: string): PaneLayout {
  const { ids, trio } = layout;
  const at = ids.indexOf(gone);
  const rest = ids.filter(id => id !== gone);
  if (ids.length === 4) {
    const tall = ids[(at + 2) % 4]!;
    return threePanes(layout, [tall, ...rest.filter(id => id !== tall)], at % 2 ? "right" : undefined);
  }
  return { ...layout, ids: trio === "right" && at > 0 ? rest.reverse() : rest };
}

function threePanes({ trio: _, ...layout }: PaneLayout, ids: string[], trio: PaneLayout["trio"]): PaneLayout {
  return { ...layout, ids, stacked: false, ...(trio && { trio }) };
}

export type PaneShape = "columns" | "rows" | "left" | "right" | "grid";

export function paneShape(layout: PaneLayout): PaneShape {
  if (layout.ids.length === 3) return layout.trio ?? "left";
  return layout.ids.length === 4 ? "grid" : layout.stacked ? "rows" : "columns";
}

/** Arranges the same panes another way, with even proportions. */
export function reshape(layout: PaneLayout, shape: PaneShape): PaneLayout {
  const next = { ...layout, x: .5, y: .5, maximized: false };
  if (layout.ids.length !== 3) return { ...next, stacked: shape === "rows" };
  const [a, b, c] = layout.ids as [string, string, string];
  // Columns read left to right, so a large right pane is the last of them.
  const ids = shape === "columns" && layout.trio === "right" ? [b, c, a]
    : shape === "right" && layout.trio === "columns" ? [c, a, b] : layout.ids;
  return threePanes(next, ids, shape === "right" || shape === "columns" ? shape : undefined);
}

export function keepsPane(session: SessionTile): boolean {
  return session.stage === "live" && session.runtimeStatus !== "exited" && session.runtimeStatus !== "unavailable";
}

export function recoverLayout(value: unknown, sessions: readonly SessionTile[]): PaneLayout | null {
  const layout = readPaneLayout(value);
  return layout && retainPanes(layout, id => sessions.some(s => s.id === id && keepsPane(s)));
}

export function togglePin(layout: PaneLayout, id: string): PaneLayout {
  return { ...layout, pinned: layout.pinned.includes(id) ? layout.pinned.filter(p => p !== id) : [...layout.pinned, id] };
}

export function selectPane(layout: PaneLayout, id: string, unavailable: readonly string[] = []): PaneLayout | null {
  const { ids, pinned, focus } = layout;
  if (ids.includes(id)) return { ...layout, focus: id };
  const at = ids.indexOf(focus);
  const target = [...ids.slice(at), ...ids.slice(0, at)].find(item => !pinned.includes(item) && !unavailable.includes(item));
  if (!target) return null;
  return { ...layout, ids: ids.map(item => item === target ? id : item), focus: id };
}

export function swapPanes(layout: PaneLayout, a: string, b: string): PaneLayout {
  return { ...layout, ids: layout.ids.map(id => id === a ? b : id === b ? a : id) };
}

export type DropZone = "left" | "right" | "top" | "bottom" | "center";

/** Where a session dropped at a point of a pane lands, with the point as fractions of that pane. */
export function dropZone(layout: PaneLayout, target: string, x: number, y: number): DropZone {
  const { ids } = layout;
  const at = ids.indexOf(target);
  const splits = ids.length < 3 || (ids.length === 3 && (at === 0 || (layout.trio === "columns" && at === 2)));
  if (!splits || (x > .26 && x < .74 && y > .26 && y < .74)) return "center";
  const vertical = ids.length === 1 ? Math.abs(y - .5) > Math.abs(x - .5) : !layout.stacked;
  return vertical ? y > .5 ? "bottom" : "top" : x > .5 ? "right" : "left";
}

export function placePane(layout: PaneLayout, id: string, target: string, zone: DropZone): PaneLayout | null {
  const { ids } = layout;
  if (!ids.includes(target) || id === target) return null;
  if (ids.includes(id)) return { ...swapPanes(layout, id, target), focus: id };
  if (zone === "center") return layout.pinned.includes(target) ? null : selectPane({ ...layout, focus: target }, id);
  if (ids.length >= MAX_PANES) return null;
  const before = zone === "left" || zone === "top";
  const pair = before ? [id, target] : [target, id];
  const next = { ...layout, focus: id, maximized: false, stacked: false };
  if (ids.length === 1) return { ...next, ids: pair, stacked: zone === "top" || zone === "bottom" };
  if (layout.stacked) return threePanes(next, [id, ...ids], zone === "left" ? undefined : "right");
  if (ids.length === 2) {
    return threePanes(next, [ids.find(item => item !== target)!, ...pair], target === ids[0] ? "right" : undefined);
  }
  const { ids: [large, first, last], trio } = layout.trio === "columns" && target === ids[2] ? reshape(layout, "right") : layout;
  if (target !== large) return null;
  const [top, bottom] = pair as [string, string];
  return threePanes(next, trio === "right" ? [first!, top, last!, bottom] : [top, first!, bottom, last!], undefined);
}

export function addPane(layout: PaneLayout, id: string): PaneLayout | null {
  if (layout.ids.includes(id)) return null;
  const target = layout.ids.length === 2 ? layout.ids[1]! : layout.ids[0]!;
  return placePane(layout, id, target, layout.ids.length === 1 || layout.stacked ? "right" : "bottom");
}

export type VisitOrigin = { focusedRuntime: string; runtimes: Map<string, string | undefined>; layout: PaneLayout | null };

export function resolveVisitReturn(sessions: readonly SessionTile[], origin: VisitOrigin) {
  const layout = origin.layout && retainPanes(origin.layout, id => {
    const s = sessions.find(item => item.id === id);
    return !!s && s.runtimeId === origin.runtimes.get(id) && keepsPane(s);
  });
  const focus = sessions.find(s => s.runtimeId === origin.focusedRuntime && s.runtimeStatus === "live")
    ?? sessions.find(s => s.id === layout?.focus);
  return focus ? { focus, layout } : null;
}
