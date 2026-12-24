import { actions, bindKey, defaultKeys, defaults, faces, finishedNotices, programs, shortcutLabel, shortcuts, textOptions,
  usePreferences, type Preferences, type Shortcut } from "../preferences";
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  DesktopPrivacySettings,
  DesktopSaveStatus,
  DesktopStateClearSavedTerminalDataResult,
  DesktopStateRevealFileResult,
} from "../../shared/desktop-state-ipc";
import { PageHeader } from "./PageHeader";
import "./settings-page.css";

export type SettingsPageProps = {
  sidebarControls?: ReactNode;
  gemini: boolean;
  deepSeek: boolean;
  /** macOS refused the last notification. */
  noticesBlocked: boolean;
  saveStatus: DesktopSaveStatus;
  settings: DesktopPrivacySettings;
  onClearSavedTerminalData: () => Promise<DesktopStateClearSavedTerminalDataResult>;
  onLeave: () => void;
  onRevealStateFile: () => Promise<DesktopStateRevealFileResult>;
  onRetrySave: () => Promise<void>;
  onUpdateSettings: (settings: DesktopPrivacySettings) => Promise<void>;
};

/** Settings is a surface beside Deck and History; Escape leaves it as it leaves History. */
export function SettingsPage({
  sidebarControls,
  gemini,
  deepSeek,
  noticesBlocked,
  saveStatus,
  settings,
  onClearSavedTerminalData,
  onLeave,
  onRevealStateFile,
  onRetrySave,
  onUpdateSettings,
}: SettingsPageProps) {
  const [section, setSection] = useState<typeof sections[number]>("Appearance");
  const { error, update } = usePreferences();
  const [clearArmed, setClearArmed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const privacyHeadingId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const clearActionRef = useRef<HTMLButtonElement | null>(null);
  const keepDataButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreClearFocusRef = useRef(false);

  useLayoutEffect(() => {
    headingRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (clearArmed) {
      keepDataButtonRef.current?.focus();
    } else if (restoreClearFocusRef.current) {
      restoreClearFocusRef.current = false;
      clearActionRef.current?.focus();
    }
  }, [clearArmed]);

  const updateRetention = (terminalScrollbackRetention: DesktopPrivacySettings["terminalScrollbackRetention"]) => {
    setMessage(null);
    void onUpdateSettings({ ...settings, terminalScrollbackRetention });
  };

  const clearSavedTerminalData = async () => {
    const result = await onClearSavedTerminalData();
    restoreClearFocusRef.current = true;
    setClearArmed(false);
    setMessage(
      result.ok
        ? `Cleared saved data for ${result.clearedSessions} session${result.clearedSessions === 1 ? "" : "s"}.`
        : result.error,
    );
  };

  const revealStateFile = async () => {
    const result = await onRevealStateFile();
    setMessage(result.ok ? "Local state file revealed." : result.error);
  };

  const cancelClearSavedTerminalData = () => {
    restoreClearFocusRef.current = true;
    setClearArmed(false);
  };

  return (
    <section
      className="settings-page"
      aria-label="Settings"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (clearArmed) cancelClearSavedTerminalData();
        else onLeave();
      }}
    >
      <PageHeader title="Settings" headingRef={headingRef} onLeave={onLeave} sidebarControls={sidebarControls}>
        <Choice label="Settings category" options={sections} value={section} onChange={choice => {
          setClearArmed(false);
          setSection(choice);
        }} />
      </PageHeader>
      <div className="settings-content">
      {error && <div role="alert" className="settings-notice error">
        Preferences could not be saved. Changes apply to this window only.
        <button className="settings-button" onClick={() => update({})}>Retry</button>
      </div>}
      {section === "Appearance" && <Appearance />}
      {section === "Terminal" && <TerminalPreferences gemini={gemini} deepSeek={deepSeek} />}
      {section === "Notifications" && <Notifications blocked={noticesBlocked} />}
      {section === "Shortcuts" && <Shortcuts />}
      {section === "Privacy" && <section className="settings-section" aria-labelledby={privacyHeadingId}>
        <header className="settings-section-header">
          <h2 id={privacyHeadingId}>Local Data & Privacy</h2>
          <p>Choose what Alfred keeps on this Mac.</p>
        </header>

        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>Saved terminal output</strong>
            <span>{settings.terminalScrollbackRetention === "off" ? "Alfred keeps each session's name, folder and conversation so it can resume, but no terminal output or agent events." : "Alfred keeps the last 80,000 characters of each terminal and the agent events, with detected secrets removed."}</span>
          </div>
          <div className="settings-segmented" role="group" aria-label="Saved terminal output">
            <button
              type="button"
              aria-pressed={settings.terminalScrollbackRetention === "redactedTail"}
              onClick={() => updateRetention("redactedTail")}
            >
              Keep recent
            </button>
            <button
              type="button"
              aria-pressed={settings.terminalScrollbackRetention === "off"}
              onClick={() => updateRetention("off")}
            >
              Off
            </button>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>Asleep sessions</strong>
            <span>
              Clear Alfred&apos;s saved terminal output, activity previews, the draft plan, and the agent event log.
              This can&apos;t be undone.
            </span>
          </div>
          {clearArmed ? (
            <div className="settings-confirm-actions">
              <button ref={keepDataButtonRef} type="button" className="settings-button" onClick={cancelClearSavedTerminalData}>
                Keep data
              </button>
              <button type="button" className="settings-button danger" onClick={() => void clearSavedTerminalData()}>
                Clear asleep sessions
              </button>
            </div>
          ) : (
            <button ref={clearActionRef} type="button" className="settings-button danger" onClick={() => setClearArmed(true)}>
              Clear asleep sessions…
            </button>
          )}
        </div>

        <div className="settings-row">
          <div className="settings-row-copy">
            <strong>Local state file</strong>
            <span>Reveal Alfred's desktop state file in Finder.</span>
          </div>
          <button type="button" className="settings-button outlined" onClick={() => void revealStateFile()}>
            Reveal in Finder
          </button>
        </div>

        {saveStatus.status === "saveFailed" && (
          <div className="settings-notice error" role="alert">
            <span>{saveStatus.message}</span>
            <button type="button" className="settings-button" onClick={() => void onRetrySave()}>
              Retry
            </button>
          </div>
        )}
        {message && (
          <div className="settings-notice" role="status">
            {message}
          </div>
        )}
      </section>}
      </div>
    </section>
  );
}

const sections = ["Appearance", "Terminal", "Notifications", "Shortcuts", "Privacy"] as const;

function Notifications({ blocked }: { blocked: boolean }) {
  const { prefs, update } = usePreferences();
  return <section className="settings-section" aria-label="Notifications">
    {blocked && <div role="alert" className="settings-notice error">
      macOS did not show Alfred's last notification. Allow Alfred in System Settings, under Notifications.
    </div>}
    <h2>Tell me when</h2>
    <Row title="An agent needs you" note="A question or a permission it cannot continue without.">
      <Toggle label="An agent needs you" checked={prefs.noticeNeedsYou} onChange={noticeNeedsYou => update({ noticeNeedsYou })} />
    </Row>
    <Row title="An agent finishes" note="After a minute of work skips quick replies.">
      <Choice label="An agent finishes" options={finishedNotices} value={prefs.noticeFinished} onChange={noticeFinished => update({ noticeFinished })} />
    </Row>
    <Row title="An agent stops with an error" note="Nothing appears for the session you are looking at.">
      <Toggle label="An agent stops with an error" checked={prefs.noticeFailed} onChange={noticeFailed => update({ noticeFailed })} />
    </Row>
    <h2>How</h2>
    <Row title="Sound" note="Only when an agent needs you.">
      <Toggle label="Sound" checked={prefs.noticeSound} onChange={noticeSound => update({ noticeSound })} />
    </Row>
    <Row title="Number on the Dock icon" note="How many sessions need you.">
      <Toggle label="Number on the Dock icon" checked={prefs.dockBadge} onChange={dockBadge => update({ dockBadge })} />
    </Row>
  </section>;
}

function Row({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return <div className="settings-row">
    <div className="settings-row-copy"><strong>{title}</strong>{note && <span>{note}</span>}</div>
    {children}
  </div>;
}

function Choice<T extends string>({ label, options, value, onChange }: {
  label: string; options: readonly T[]; value: T; onChange: (choice: T) => void;
}) {
  return <div className="settings-segmented" role="group" aria-label={label}>
    {options.map(id => <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}>{id}</button>)}
  </div>;
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (next: boolean) => void }) {
  return <button type="button" role="switch" className="settings-toggle" aria-checked={checked} aria-label={label}
    onClick={() => onChange(!checked)}><span /></button>;
}

function Appearance() {
  const { prefs, update } = usePreferences();
  return <section className="settings-section" aria-label="Appearance">
    <h2>Sidebar</h2>
    <Row title="Window material" note="Glass follows your system transparency settings.">
      <Choice label="Window material" options={["Glass", "Solid"]} value={prefs.solid ? "Solid" : "Glass"}
        onChange={choice => update({ solid: choice === "Solid" })} />
    </Row>
    <Row title="Spacing">
      <Choice label="Sidebar spacing" options={["Default", "Compact"]} value={prefs.compact ? "Compact" : "Default"}
        onChange={choice => update({ compact: choice === "Compact" })} />
    </Row>
    <Row title="Preview sessions on hover">
      <Toggle label="Preview sessions on hover" checked={prefs.preview} onChange={preview => update({ preview })} />
    </Row>
    <h2>Workspace</h2>
    <Row title="Restore layout on launch" note="Reopen panes, Tools and available previews. Sessions stay asleep.">
      <Toggle label="Restore layout on launch" checked={prefs.restore} onChange={restore => update({ restore })} />
    </Row>
  </section>;
}

function TerminalPreferences({ gemini, deepSeek }: { gemini: boolean; deepSeek: boolean }) {
  const { prefs, update } = usePreferences();
  const { fontSize, fontFamily, lineHeight } = textOptions(prefs);
  return <section className="settings-section" aria-label="Terminal preferences">
    <h2>Terminal text</h2>
    <div className="settings-sample" style={{ fontSize, fontFamily, lineHeight: lineHeight * 1.3 }}>
      <span>~/alfred</span> $ git status<br/>On branch main<br/>$ <i className={prefs.cursor} />
    </div>
    <Row title="Typeface">
      <Choice label="Typeface" options={Object.keys(faces) as (keyof typeof faces)[]} value={prefs.face} onChange={face => update({ face })} />
    </Row>
    <Row title="Font size">
      <div className="settings-segmented">
        <button aria-label="Decrease font size" disabled={prefs.size <= 11} onClick={() => update({ size: prefs.size - 1 })}>−</button>
        <output>{prefs.size} px</output>
        <button aria-label="Increase font size" disabled={prefs.size >= 20} onClick={() => update({ size: prefs.size + 1 })}>+</button>
      </div>
    </Row>
    <Row title="Line spacing">
      <Choice label="Line spacing" options={["Tight","Default","Wide"] as const} value={prefs.line} onChange={line => update({ line })} />
    </Row>
    <Row title="Cursor">
      <Choice label="Cursor" options={["Bar","Block","Underline"]} value={prefs.cursor[0]!.toUpperCase()+prefs.cursor.slice(1)}
        onChange={choice => update({ cursor: choice.toLowerCase() as Preferences["cursor"] })} />
    </Row>
    <h2>New sessions</h2>
    <Row title="Default program">
      <select aria-label="Default program" value={prefs.program} onChange={event => update({ program: event.target.value as Preferences["program"] })}>
        {Object.entries(programs).map(([id, name]) =>
          <option value={id} key={id} disabled={(id === "gemini" && !gemini) || (id === "deepseek" && !deepSeek)}>{name}</option>)}
      </select>
    </Row>
    <Row title="Restore terminal defaults">
      <button className="settings-button outlined" onClick={() => update({ size: defaults.size, line: defaults.line,
        cursor: defaults.cursor, face: defaults.face, program: defaults.program })}>Reset</button>
    </Row>
  </section>;
}

function Shortcuts() {
  const { prefs, update } = usePreferences();
  const [binding, setBinding] = useState<Shortcut>();
  const [issue, setIssue] = useState("");
  return <section className="settings-section" aria-label="App shortcuts">
    <Row title="App shortcuts" note={`Choose an action and press one key. Alfred adds ${navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}. Esc cancels. Backspace clears an optional shortcut.`}>
      <button className="settings-button outlined" onClick={() => { setIssue(""); update({ keys: defaultKeys }); }}>Restore defaults</button>
    </Row>
    {actions.map(action => <Row key={action} title={shortcuts[action]}>
      <div className="settings-binding">
        {binding === action && issue && <span role="alert">{issue}</span>}
        <button className="settings-button outlined" aria-label={"Change shortcut for " + shortcuts[action]}
          aria-pressed={binding === action} onClick={event => { event.currentTarget.focus(); setIssue(""); setBinding(action); }}
          onBlur={() => setBinding(undefined)}
          onKeyDown={event => {
            if (binding !== action || event.key === "Tab") return;
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Escape") { setBinding(undefined); return; }
            if (["Meta","Control","Shift","Alt"].includes(event.key)) return;
            const key = event.key === "Backspace" ? "" : event.key.toLowerCase();
            const keys = bindKey(prefs.keys, action, key);
            if (typeof keys === "string") setIssue(keys);
            else { update({ keys }); setBinding(undefined); }
          }}>
          {binding === action ? "Press a key…" : shortcutLabel(prefs.keys[action]) || "Assign"}
        </button>
      </div>
    </Row>)}
  </section>;
}
