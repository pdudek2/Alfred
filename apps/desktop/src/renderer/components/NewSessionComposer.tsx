import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown } from "lucide-react";
import { TileKindIcon } from "../tile-kind-icon";
import { ChromeMenu } from "./ChromeMenu";
import "./new-session-composer.css";

export type NewSessionKind = "codex" | "claude" | "gemini" | "deepseek" | "terminal" | "plan";
type Project = { id: string; label: string; rootPath?: string; rootStatus?: string; gitBranch?: string };
export type NewSessionComposerProps = {
  expanded: boolean;
  /** Only an explicit open (⌘N, a click) takes focus; an expanded empty deck waits. */
  autoFocus?: boolean;
  restRef?: RefObject<HTMLButtonElement | null> | undefined;
  projects: Project[];
  projectId: string;
  kind: NewSessionKind;
  draft: string;
  initialWorktree?: boolean;
  /** False when Claude Code has not been told to trust the project's folder yet; unknown counts as trusted. */
  claudeTrusted?: boolean | undefined;
  /** Set when the session starts as a worker of another ("New worker" on its rail row). */
  parentTitle?: string | undefined;
  /** DeepSeek runs Claude Code on DeepSeek's API and needs its key; without one it is not offered. */
  deepSeekAvailable?: boolean;
  /** Gemini runs in Google's `agy`; without it installed it is not offered. */
  geminiAvailable?: boolean;
  blockedReason?: string | undefined;
  requestError?: string | undefined;
  disabled?: boolean;
  onProjectChange: (id: string) => void;
  onKindChange: (kind: Exclude<NewSessionKind, "plan">) => void;
  onDraftChange: (draft: string) => void;
  onStart: (worktree: boolean) => Promise<boolean> | boolean;
  onClose: () => void;
  /** False while closing would leave the same empty composer in place. */
  canCancel?: boolean;
};
const kinds = [
  ["codex", "Codex"],
  ["claude", "Claude"],
  ["gemini", "Gemini"],
  ["deepseek", "DeepSeek"],
  ["terminal", "Terminal"],
] as const;
const kindMark = { codex: "codex", claude: "claude", gemini: "gemini", deepseek: "deepseek", terminal: "manual" } as const;

export function NewSessionComposer({ expanded, ...props }: NewSessionComposerProps) {
  return (
    <div className="new-session-dock" data-open={props.autoFocus || undefined}>
      {expanded && <ComposerForm {...props} />}
    </div>
  );
}

function ComposerForm({ autoFocus = true, restRef, projects, projectId, kind, draft, initialWorktree = false, claudeTrusted = true, parentTitle, deepSeekAvailable = false, geminiAvailable = false, blockedReason, requestError, disabled = false, onProjectChange, onKindChange, onDraftChange, onStart, onClose, canCancel = true }: Omit<NewSessionComposerProps, "expanded">) {
  const formRef = useRef<HTMLFormElement>(null);
  const [opener] = useState(() => document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
  const [worktreeChoice, setWorktree] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submitting = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const lastFocus = useRef<HTMLElement | null>(null);
  const project = projects.find((item) => item.id === projectId);
  // A worktree needs the project to be a git repository on a branch.
  const worktreeOffered = kind !== "terminal" && kind !== "plan" && Boolean(project?.rootPath && project.gitBranch);
  // `claude --worktree` exits at once in a folder Claude does not trust yet, where plain `claude` asks.
  const needsClaudeTrust = (kind === "claude" || kind === "deepseek") && !claudeTrusted;
  const worktree = !needsClaudeTrust && (worktreeChoice ?? initialWorktree);
  const reason = project?.rootStatus === "missing" ? "Reconnect the project folder first." : kind === "plan" ? blockedReason : undefined;
  const invalid = disabled || busy || !project || Boolean(reason) || (kind === "plan" && !draft.trim());
  const kindTitle = kinds.find(([value]) => value === kind)?.[1] ?? "";
  const close = () => {
    onClose();
    queueMicrotask(() => (opener?.isConnected ? opener : restRef?.current)?.focus());
  };
  useLayoutEffect(() => {
    if (!autoFocus) return;
    const form = formRef.current;
    (form?.querySelector<HTMLTextAreaElement>("textarea") ?? form?.querySelector<HTMLInputElement>("input:checked"))?.focus();
  }, [autoFocus]);
  // The palette suspends the composer; closing it hands focus back to where you were typing.
  useLayoutEffect(() => {
    if (!disabled) lastFocus.current?.focus();
  }, [disabled]);
  const submit = async () => {
    if (invalid || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const started = await onStart(worktreeOffered && worktree);
      if (started && mounted.current) close();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to start. Try again.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const status = busy ? (kind === "plan" ? "Thinking…" : "Starting…") : error ?? (kind === "plan" ? requestError : undefined) ?? reason
    ?? (worktreeOffered && needsClaudeTrust ? `Claude asks to trust ${project?.label} first. Start it here once without a worktree.` : undefined)
    ?? (disabled ? "New session paused while another Alfred panel is active." : "");
  return (
    <form ref={formRef} className="new-session-composer" aria-label="New session" aria-busy={busy} inert={disabled}
      onFocusCapture={(event) => { lastFocus.current = event.target; }}
      // Leaving for the terminal means the palette must not pull focus back here when it closes.
      onBlurCapture={(event) => { if (!disabled && !formRef.current?.contains(event.relatedTarget as Node | null)) lastFocus.current = null; }}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      onKeyDown={(event) => {
        if (disabled || event.nativeEvent.isComposing) return;
        if (event.key === "Escape") {
          if (event.defaultPrevented || formRef.current?.querySelector('[role="menu"]')) return;
          event.preventDefault();
          close();
          return;
        }
        if (event.key !== "Enter") return;
        const target = event.target as HTMLElement;
        const command = event.metaKey || event.ctrlKey;
        if (!command && (target.closest(".chrome-menu") || target.closest("button"))) return;
        if (target.tagName === "TEXTAREA" && event.shiftKey && !command) return;
        event.preventDefault();
        void submit();
      }}>
      <header className="new-session-target">
        <span title={parentTitle}>{parentTitle !== undefined ? <>Worker of <strong>{parentTitle}</strong></> : kind === "plan" ? "Plan with Alfred" : "New session"}</span>
        {parentTitle !== undefined ? <strong title={project?.label}>{project?.label}</strong> : (
          <ChromeMenu label="Choose project" title="Projects" selectedItemId={projectId}
            items={projects.map((item) => ({
              id: item.id, label: item.label, disabled: busy || disabled || item.rootStatus === "missing",
              run: () => { setWorktree(undefined); onProjectChange(item.id); },
            }))}>
            <span>{project?.label ?? "Choose project"}</span><ChevronDown aria-hidden="true" size={14} />
          </ChromeMenu>
        )}
      </header>
      <p className="new-session-path" title={project?.rootPath}>
        {project?.rootPath ?? "Separate scratch folder · no repository"}
      </p>
      {kind !== "plan" && (
        <fieldset disabled={busy || disabled} className="new-session-kinds">
          <legend className="visually-hidden">Kind</legend>
          {kinds.filter(([value]) =>
            (value !== "deepseek" || deepSeekAvailable)
            && (value !== "gemini" || geminiAvailable)
            && (value !== "terminal" || parentTitle === undefined),
          ).map(([value, title]) => (
            <label key={value} className={kind === value ? "selected" : undefined}>
              <input type="radio" name="new-session-kind" value={value} checked={kind === value} onChange={() => onKindChange(value)} />
              <span className={`new-session-mark kind-${kindMark[value]}`}><TileKindIcon kind={kindMark[value]} size={14} /></span>
              {title}
            </label>
          ))}
        </fieldset>
      )}
      {kind === "terminal" ? <p className="new-session-shell">Opens a shell in the drawer.</p> : (
        <div className="new-session-prompt">
          <label className="visually-hidden" htmlFor="new-session-prompt">{kind === "plan" ? "Goal" : "First prompt"}</label>
          <textarea id="new-session-prompt" rows={2} required={kind === "plan"} value={draft} disabled={busy || disabled}
            placeholder={kind === "plan" ? "Describe the goal for this plan" : `First prompt for ${kindTitle} (optional)`}
            onChange={(event) => onDraftChange(event.target.value)} />
        </div>
      )}
      {worktreeOffered && (
        <label className="new-session-worktree" title={`${project?.label} stays untouched until you merge`}>
          <input type="checkbox" checked={worktree} disabled={busy || disabled || needsClaudeTrust} onChange={(event) => setWorktree(event.target.checked)} />
          New worktree <span>from {project?.gitBranch}</span>
        </label>
      )}
      <div className="new-session-status" role="status">{status}</div>
      <footer>
        {kind !== "terminal" && <span className="new-session-hint" aria-hidden="true"><kbd>⇧↩</kbd> new line</span>}
        {canCancel && <button type="button" className="new-session-cancel" disabled={disabled} onClick={close}>Cancel <kbd aria-hidden="true">esc</kbd></button>}
        <button type="submit" className="new-session-start" disabled={invalid}>Start <kbd aria-hidden="true">↩</kbd></button>
      </footer>
    </form>
  );
}
