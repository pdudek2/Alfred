import { MAX_PANES, readPaneLayout, type PaneLayout } from "../shared/pane-layout";
import type { SessionTile } from "./session-state";

export function singlePane(id: string): PaneLayout {
  return { ids: [id], focus: id, pinned: [], x: .5, y: .5, stacked: false, maximized: false };
}

export function retainPanes(layout: PaneLayout, keep: (id: string) => boolean): PaneLayout | null {
  const ids = layout.ids.filter(keep);
  if (ids.length === layout.ids.length) return layout;
  return readPaneLayout({ ...layout, ids });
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
  if (ids.length === 2) return { ...next, ids: [ids.find(item => item !== target)!, ...pair] };
  // In a trio the first pane spans both rows. Split it without displacing the two on the right.
  return { ...next, ids: before ? [id, ids[1]!, ids[0]!, ids[2]!] : [ids[0]!, ids[1]!, id, ids[2]!] };
}

export function addPane(layout: PaneLayout, id: string): PaneLayout | null {
  if (layout.ids.includes(id)) return null;
  const target = layout.ids.length === 2 ? layout.ids[1]! : layout.ids[0]!;
  return placePane(layout, id, target, layout.ids.length === 1 ? "right" : "bottom");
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
