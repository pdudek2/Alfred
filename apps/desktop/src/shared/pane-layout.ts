export type PaneLayout = {
  ids: string[];
  focus: string;
  pinned: string[];
  x: number;
  y: number;
  stacked: boolean;
  /** How three panes sit. The first one is large on the left unless this says otherwise. */
  trio?: "right" | "columns";
  maximized: boolean;
};

export const MAX_PANES = 4;
export function paneRatio(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(.8, Math.max(.2, value)) : .5;
}

export function readPaneLayout(value: unknown): PaneLayout | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<PaneLayout>;
  if (!Array.isArray(raw.ids)) return null;
  const ids = [...new Set(raw.ids.slice(0, MAX_PANES).filter(id => typeof id === "string" && id.trim() && id.length <= 256))];
  if (!ids.length) return null;
  return {
    ids,
    focus: raw.focus && ids.includes(raw.focus) ? raw.focus : ids[0]!,
    pinned: ids.length === 1 ? [] : ids.filter(id => Array.isArray(raw.pinned) && raw.pinned.includes(id)),
    x: ids.length === 1 ? .5 : paneRatio(raw.x),
    y: ids.length === 1 ? .5 : paneRatio(raw.y),
    stacked: ids.length === 2 && raw.stacked === true,
    ...(ids.length === 3 && (raw.trio === "right" || raw.trio === "columns") && { trio: raw.trio }),
    maximized: ids.length > 1 && raw.maximized === true,
  };
}
