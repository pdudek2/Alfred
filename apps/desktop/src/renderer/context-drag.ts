import type { Terminal } from "@xterm/xterm";
import { useEffect, useRef, type DragEvent as ReactDragEvent } from "react";

const MIME = "application/x-alfred-context";
const TARGETS = ".terminal-tile[data-session-id], .session-tree-row[data-session-id], [role=tab][data-session-id]";

/** `quote` is text that says nothing of where it is from; `from` is its session, else the focused one. */
export type CarriedContext = { text: string; quote: boolean; from?: string };

// The text stays here, so a page in Preview cannot pass its own drag off as Alfred's.
let carrying: CarriedContext | null = null;

/** Starts carrying text to a terminal; other apps can take it as plain text. */
export function dragContext(event: DragEvent | ReactDragEvent, text: string, { quote = true, from }: { quote?: boolean; from?: string } = {}) {
  const data = event.dataTransfer;
  if (!data || !text.trim()) return event.preventDefault();
  carrying = { text, quote, ...(from && { from }) };
  data.setData(MIME, "");
  data.setData("text/plain", text);
  data.effectAllowed = "copy";
}

/**
 * Lets a selection be picked up and carried like any selected text. xterm draws its own selection, so the browser has
 * nothing to drag: a press inside it makes the terminal draggable until the button goes up. In a program that tracks the
 * mouse, such as Claude Code or Codex, Option makes the selection.
 */
export function dragTerminalSelection(host: HTMLElement, terminal: Terminal, sessionId: string): () => void {
  let pressed = false;
  const release = () => {
    pressed = false;
    host.draggable = false;
  };
  const tracksMouse = () => terminal.modes.mouseTrackingMode !== "none";
  const down = (event: MouseEvent) => {
    if (event.altKey) {
      // At a shell's prompt Option keeps its own uses: a click moves the cursor and a drag selects a column.
      const forced = tracksMouse();
      terminal.options.macOptionClickForcesSelection = forced;
      terminal.options.altClickMovesCursor = !forced;
    }
    // A second or third click selects a word or a line.
    if (event.button !== 0 || event.detail > 1 || event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return;
    if (!terminal.getSelection().trim() || !overSelection(host, terminal, event)) return;
    event.stopPropagation();
    pressed = true;
    host.draggable = true;
  };
  // xterm takes a reported move for typing, which clears the selection.
  const hover = (event: MouseEvent) => {
    if (!event.buttons && terminal.hasSelection() && tracksMouse()) event.stopPropagation();
  };
  const up = () => {
    if (!pressed) return;
    release();
    terminal.clearSelection();
    terminal.focus();
  };
  const end = (event: DragEvent) => {
    if (pressed && event.dataTransfer?.dropEffect === "copy") terminal.clearSelection();
    release();
  };
  const start = (event: DragEvent) => {
    if (!pressed) return;
    dragContext(event, terminal.getSelection().trim(), { from: sessionId });
    const label = document.createElement("div");
    label.className = "context-drag-label";
    label.textContent = "Selected text";
    document.body.append(label);
    event.dataTransfer?.setDragImage(label, -12, -8);
    requestAnimationFrame(() => label.remove());
  };
  host.addEventListener("mousedown", down, true);
  host.addEventListener("mousemove", hover, true);
  host.addEventListener("dragstart", start);
  window.addEventListener("mouseup", up);
  window.addEventListener("dragend", end);
  return () => {
    host.removeEventListener("mousedown", down, true);
    host.removeEventListener("mousemove", hover, true);
    host.removeEventListener("dragstart", start);
    window.removeEventListener("mouseup", up);
    window.removeEventListener("dragend", end);
  };
}

function overSelection(host: HTMLElement, terminal: Terminal, event: MouseEvent): boolean {
  const selected = terminal.getSelectionPosition();
  const screen = host.querySelector(".xterm-screen")?.getBoundingClientRect();
  if (!selected || !screen) return false;
  const x = Math.floor((event.clientX - screen.left) * terminal.cols / screen.width);
  const y = Math.floor((event.clientY - screen.top) * terminal.rows / screen.height) + terminal.buffer.active.viewportY;
  const { start, end } = selected;
  return x >= 0 && x < terminal.cols && y >= start.y && y <= end.y
    && (y !== start.y || x >= start.x) && (y !== end.y || x < end.x);
}

/** A text field takes the text by itself, as from any app. */
function overField(event: DragEvent): boolean {
  return event.target instanceof Element && event.target.closest("input, textarea") !== null;
}

/** Any terminal, sidebar row or shell tab whose session runs takes carried text. */
export function useContextDrop(
  find: (sessionId: string) => { title: string; running: boolean } | null,
  drop: (sessionId: string, context: CarriedContext) => void,
) {
  const latest = useRef({ find, drop });
  useEffect(() => { latest.current = { find, drop }; });
  useEffect(() => {
    let over: HTMLElement | null = null;
    const mark = (target: HTMLElement | null, label = "") => {
      if (over !== target) over?.removeAttribute("data-receive");
      over = target;
      target?.setAttribute("data-receive", label);
    };
    const carried = (event: DragEvent) => (carrying !== null && event.dataTransfer?.types.includes(MIME)) ?? false;
    const under = (event: DragEvent) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(TARGETS) : null;
      const session = target && latest.current.find(target.dataset.sessionId!);
      return target && session ? { target, ...session } : null;
    };
    const move = (event: DragEvent) => {
      if (!carried(event)) return;
      const found = under(event);
      if (!found && overField(event)) return mark(null);
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer!.dropEffect = found?.running ? "copy" : "none";
      mark(found?.target ?? null, found ? (found.running ? "Paste into " : "Unavailable · ") + found.title : "");
    };
    const leave = (event: DragEvent) => { if (!event.relatedTarget) mark(null); };
    const end = () => {
      carrying = null;
      mark(null);
    };
    const take = (event: DragEvent) => {
      if (!carried(event)) return;
      const found = under(event);
      const context = carrying;
      end();
      if (!found && overField(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (context && found?.running) latest.current.drop(found.target.dataset.sessionId!, context);
    };
    document.addEventListener("dragenter", move, true);
    document.addEventListener("dragover", move, true);
    document.addEventListener("dragleave", leave, true);
    document.addEventListener("dragend", end, true);
    document.addEventListener("drop", take, true);
    return () => {
      mark(null);
      document.removeEventListener("dragenter", move, true);
      document.removeEventListener("dragover", move, true);
      document.removeEventListener("dragleave", leave, true);
      document.removeEventListener("dragend", end, true);
      document.removeEventListener("drop", take, true);
    };
  }, []);
}
