import { Columns2, LayoutGrid, Plus, Square } from "lucide-react";
import { useState, type Ref } from "react";
import type { PaneLayout } from "../../shared/pane-layout";
import { paneShape, reshape, singlePane, type PaneShape } from "../pane-layout";
import { shortcutLabel, usePreferences } from "../preferences";
import type { SessionTile } from "../session-state";
import { sessionTileKind } from "../tile-kind";
import { TileKindIcon } from "../tile-kind-icon";
import { ChromeMenu, type ChromeMenuItem } from "./ChromeMenu";
import "./layout-menu.css";

const SHAPES: Record<number, [PaneShape, string][]> = {
  2: [["columns", "Side by side"], ["rows", "Stacked"]],
  3: [["left", "Large left"], ["right", "Large right"], ["columns", "Columns"]],
  4: [["grid", "Grid"]],
};
const MIN_PANE = 275;

export type LayoutMenuProps = {
  layout: PaneLayout;
  /** Running sessions with no pane yet; empty when the layout is full. */
  candidates: { session: SessionTile; project: string }[];
  canAdd: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  onApply: (next: PaneLayout) => void;
  onAdd: (id: string) => void;
  onNewSession: () => void;
};

export function LayoutMenu({ layout, candidates, canAdd, triggerRef, onApply, onAdd, onNewSession }: LayoutMenuProps) {
  const { prefs } = usePreferences();
  const [room, setRoom] = useState(Infinity);
  const count = layout.ids.length;
  const several = count > 1;
  const current = paneShape(layout);
  const items: ChromeMenuItem[] = (SHAPES[count] ?? []).map(([shape, label]) => {
    const tight = count === 3 && shape === "columns" && room < 3 * MIN_PANE + 2;
    return {
      id: shape,
      label,
      className: "layout-shape",
      checked: shape === current,
      disabled: tight,
      ...(tight && { title: "The window is too narrow for three columns" }),
      icon: <span className="layout-picture" data-shape={shape} data-count={count} aria-hidden="true">{layout.ids.map(id => <i key={id} />)}</span>,
      run: () => onApply(reshape(layout, shape)),
    };
  });
  if (canAdd) {
    const add: ChromeMenuItem[] = candidates.map(({ session, project }) => ({
      id: session.id,
      label: session.title,
      detail: project,
      icon: <TileKindIcon kind={sessionTileKind(session)} size={15} />,
      run: () => onAdd(session.id),
    }));
    add.push({
      id: "new", label: "New session",
      ...(prefs.keys.new && { detail: shortcutLabel(prefs.keys.new) }),
      icon: <Plus size={15} />, run: onNewSession,
    });
    items.push({ ...add[0]!, heading: several ? "Add a terminal" : "Open beside this one" }, ...add.slice(1));
  }
  if (several) items.push({
    id: "only", label: "Show only this session", className: "layout-only", icon: <Square size={14} />,
    run: () => onApply(singlePane(layout.focus)),
  });

  return (
    <ChromeMenu className="layout-menu" items={items} label={several ? "Layout" : "Split terminal"}
      title={several ? "Arrange terminals" : "Open a running terminal or start a new one beside this one"}
      {...(triggerRef && { triggerRef })}
      onOpen={() => setRoom(document.querySelector(".terminal-grid")?.clientWidth ?? Infinity)}>
      {several ? <LayoutGrid size={14} /> : <Columns2 size={14} />}<span>{several ? "Layout" : "Split"}</span>
    </ChromeMenu>
  );
}
