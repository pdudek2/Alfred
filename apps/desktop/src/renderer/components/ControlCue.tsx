import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** Where a command's control sits in the window: `at` is its selector. */
export type Cue = { label: string; at: string; detail: string; shortcut?: string };

const GAP = 12;

export function visibleControl(at: string): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>(at)].find(node => node.getClientRects().length > 0 && !node.closest("[inert]")) ?? null;
}

/** Points at one control and says what it does, until you click or move elsewhere. Escape also hands the keyboard back. */
export function ControlCue({ cue, onClose }: { cue: Cue; onClose: () => void }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });
  const [place, setPlace] = useState<{ left: number; top: number; side: "right" | "above" | "below" } | null>(null);

  useLayoutEffect(() => {
    // The palette has just handed the keyboard back to where it was.
    const previous = document.activeElement;
    const target = visibleControl(cue.at);
    const box = boxRef.current;
    if (!target || !box) {
      closeRef.current();
      return;
    }
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
    target.focus({ preventScroll: true });
    target.setAttribute("data-located", "");
    target.setAttribute("aria-describedby", "control-cue");
    const at = target.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = box;
    const side = target.closest(".project-navigator") ? "right" : at.top + at.height / 2 > window.innerHeight / 2 ? "above" : "below";
    const keep = (value: number, size: number, room: number) => Math.max(8, Math.min(value, room - size - 8));
    setPlace({
      side,
      left: keep(side === "right" ? at.right + GAP : at.left + at.width / 2 - width / 2, width, window.innerWidth),
      top: keep(side === "right" ? at.top + at.height / 2 - height / 2 : side === "above" ? at.top - height - GAP : at.bottom + GAP, height, window.innerHeight),
    });
    const away = (event: Event) => {
      if (!(event.target instanceof Node && target.contains(event.target))) closeRef.current();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (previous instanceof HTMLElement) previous.focus();
      closeRef.current();
    };
    const gone = () => closeRef.current();
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("focusin", away, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", gone);
    target.addEventListener("click", gone);
    return () => {
      target.removeAttribute("data-located");
      target.removeAttribute("aria-describedby");
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("focusin", away, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", gone);
      target.removeEventListener("click", gone);
    };
  }, [cue.at]);

  return (
    <div ref={boxRef} id="control-cue" className="control-cue" role="status" data-side={place?.side} style={place ?? { visibility: "hidden" }}>
      <div><strong>{cue.label}</strong>{cue.shortcut && <kbd>{cue.shortcut}</kbd>}</div>
      <p>{cue.detail}</p>
    </div>
  );
}
