import { ArrowLeft, ChevronDown, ListFilter, RefreshCcw, Search } from "lucide-react";
import type { ChangeEvent, KeyboardEvent, ReactNode, RefObject } from "react";
import {
  SESSIONS_PAGE_SIZE,
  type SessionSummary,
  type SessionsProjectInput,
} from "../../shared/sessions-ipc";
import { historyKindLabel } from "../history-presentation";
import type { SessionsProjectionPage } from "../sessions-projection";
import { isFreeChatPath } from "../session-scope";
import type { SessionDisplayStatus } from "../session-status";
import type { SessionsViewState } from "../sessions-view-state";
import { historyDayGroup, sessionAgeShort, sessionDateTimeLabel, type HistoryDayGroup } from "../session-time";
import { moveTabFocus } from "../tab-keys";
import { tileKindMeta, type TileKind } from "../tile-kind";
import { TileKindIcon } from "../tile-kind-icon";
import { SessionStatusGlyph } from "./SessionStatusGlyph";

const RESULTS_DOM_ID = "sessions-results";
const timeOfDay = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export type HistoryRow = { kind: TileKind; status: SessionDisplayStatus };

const SOURCE_TABS: ReadonlyArray<{ id: SessionsViewState["source"]; label: string }> = [
  { id: "all", label: "All" },
  { id: "managed", label: "From Alfred" },
  { id: "external-codex", label: "Codex CLI" },
  { id: "external-claude", label: "Claude Code" },
];

type SessionsNavigatorProps = {
  activeSessionKey: string | null;
  externalSessionsError: string | null;
  loadingExternalSessions: boolean;
  navigatorRef: RefObject<HTMLDivElement | null>;
  now: number;
  projection: SessionsProjectionPage;
  projectCounts: Record<string, number>;
  searchRef: RefObject<HTMLInputElement | null>;
  showControls: boolean;
  day: ReactNode;
  onBack: () => void;
  state: SessionsViewState;
  rowsByKey: ReadonlyMap<string, HistoryRow>;
  workspaces: SessionsProjectInput[];
  onActiveSessionKeyChange: (sessionKey: string | null) => void;
  onRefreshExternalSessions: () => void;
  onSelectSession: (session: SessionSummary) => void;
  onSelectProject: (projectId: string) => void;
  onFocusTargetChange: (target: "search" | "results") => void;
  onStatePatch: (patch: Partial<SessionsViewState>) => void;
};

export function SessionsNavigator({
  activeSessionKey,
  externalSessionsError,
  loadingExternalSessions,
  navigatorRef,
  now,
  projection,
  projectCounts,
  searchRef,
  showControls,
  day,
  onBack,
  state,
  rowsByKey,
  workspaces,
  onActiveSessionKeyChange,
  onRefreshExternalSessions,
  onSelectSession,
  onSelectProject,
  onFocusTargetChange,
  onStatePatch,
}: SessionsNavigatorProps) {
  const filterCount = Number(state.selectedProjectId !== "all") + Number(state.source !== "all");
  const filtersOpen = !day && (state.filtersOpen ?? filterCount > 0);
  const activeIndex = Math.max(0, projection.items.findIndex((item) => item.sessionKey === activeSessionKey));
  const selectedDomId = projection.items.length > 0 ? optionDomId(activeIndex) : undefined;
  const resultStatus = loadingExternalSessions && projection.items.length === 0
    ? "…"
    : externalSessionsError && projection.items.length === 0
      ? "—"
    : String(projection.total);
  const hasNextPage = (state.pageIndex + 1) * SESSIONS_PAGE_SIZE < projection.total;
  // A project is offered while it has sessions of its own; one rooted in the free chats folder only
  // while it is the scope the workspace opened.
  const projectOptions = workspaces.filter((workspace) => (
    state.selectedProjectId === workspace.id
    || (!isFreeChatsWorkspace(workspace) && (projectCounts[workspace.id] ?? 0) > 0)
  ));
  // The list is sorted by time, so each day group is one run of rows. Indexes stay those of the flat list.
  const dayGroups: Array<{ label: HistoryDayGroup; rows: Array<{ session: SessionSummary; index: number }> }> = [];
  projection.items.forEach((session, index) => {
    const label = historyDayGroup(session.updatedAt, now);
    const current = dayGroups.at(-1);
    if (current?.label === label) current.rows.push({ session, index });
    else dayGroups.push({ label, rows: [{ session, index }] });
  });

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (projection.items.length === 0) return;
    if (event.key === "Enter") {
      event.preventDefault();
      const session = projection.items[activeIndex];
      if (session) onSelectSession(session);
      return;
    }
    const nextIndex = event.key === "ArrowDown"
      ? Math.min(projection.items.length - 1, activeIndex + 1)
      : event.key === "ArrowUp"
        ? Math.max(0, activeIndex - 1)
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? projection.items.length - 1
            : undefined;
    if (nextIndex === undefined) return;
    event.preventDefault();
    const session = projection.items[nextIndex];
    onActiveSessionKeyChange(session?.sessionKey ?? null);
    document.getElementById(optionDomId(nextIndex))?.scrollIntoView?.({ block: "nearest" });
  };

  return (
    <>
      <header className="history-header">
        <div className="sessions-navigator__scope" role="group" aria-label="Session scope controls">
          <div className="history-toolbar">
            <button type="button" onClick={onBack} aria-label={day ? "Back to Analytics" : "Back to workspace"}
              title={day ? "Back to Analytics" : "Back to workspace"}>
              <ArrowLeft size={17} />{day && "Analytics"}
            </button>
            <h1>History</h1>
            {showControls && (
              <>
                <span aria-label="Session count" aria-live="polite" aria-atomic="true" role="status">{resultStatus}</span>
                <label className="sessions-navigator__search">
                  <Search aria-hidden="true" size={15} />
                  <input
                    ref={searchRef}
                    type="search"
                    aria-label="Search sessions"
                    placeholder="Search titles and summaries"
                    title="Search titles, projects, models and summaries"
                    value={state.query}
                    onChange={(event: ChangeEvent<HTMLInputElement>) => onStatePatch({ query: event.target.value, pageIndex: 0 })}
                    onFocus={() => onFocusTargetChange("search")}
                  />
                </label>
                {!day && (
                  <button type="button" className="history-filters" aria-expanded={filtersOpen}
                    aria-label="Filters" onClick={() => onStatePatch({ filtersOpen: !filtersOpen })}>
                    <ListFilter size={16} /> Filters{filterCount && !filtersOpen ? ` · ${filterCount}` : ""}
                  </button>
                )}
                <button type="button" aria-label="Refresh external sessions" title="Refresh external sessions"
                  disabled={loadingExternalSessions} onClick={onRefreshExternalSessions}>
                  <RefreshCcw aria-hidden="true" size={13} />
                </button>
              </>
            )}
          </div>
          {day}
          {showControls && filtersOpen && (
            <div className="sessions-navigator__filters">
              <label className="sessions-navigator__project">
                <select
                  aria-label="Project scope"
                  value={state.selectedProjectId}
                  onChange={(event) => onSelectProject(event.target.value)}
                >
                  <option value="all">all projects</option>
                  {projectOptions.map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>{workspace.label}</option>
                  ))}
                  <option value="free-chats">Free Chats</option>
                </select>
                <ChevronDown aria-hidden="true" size={11} />
              </label>
              <div className="sessions-navigator__tabs text-tabs" role="tablist" aria-label="Source" onKeyDown={moveTabFocus}>
                {SOURCE_TABS.map((tab) => (
                  <button
                    type="button"
                    role="tab"
                    key={tab.id}
                    aria-selected={state.source === tab.id}
                    aria-controls={RESULTS_DOM_ID}
                    tabIndex={state.source === tab.id ? 0 : -1}
                    onClick={() => onStatePatch({ source: tab.id, pageIndex: 0 })}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </header>
      <aside className="sessions-navigator" aria-label="History">
        {externalSessionsError && projection.items.length > 0 && (
          <p className="sessions-navigator__notice"><span>External sessions may be incomplete.</span><span>{externalSessionsError}</span></p>
        )}
        <div
          ref={navigatorRef}
          id={RESULTS_DOM_ID}
          className="sessions-results"
          role="listbox"
          aria-label="Session results"
          aria-activedescendant={selectedDomId}
          tabIndex={0}
          onFocus={() => onFocusTargetChange("results")}
          onKeyDown={handleListKeyDown}
          onScroll={(event) => onStatePatch({ navigatorScrollTop: event.currentTarget.scrollTop })}
        >
          {dayGroups.map((group) => (
            <div className="sessions-results__day" role="group" aria-label={group.label} key={group.label}>
              <div className="sessions-results__day-label" aria-hidden="true">{group.label}</div>
              {group.rows.map(({ session, index }) => {
                const { kind, status } = rowsByKey.get(session.sessionKey)!;
                const program = session.source === "managed" ? tileKindMeta(kind).label : historyKindLabel(session);
                const project = session.project.id ? session.project.label : session.locationLabel;
                const signal = status.kind === "needs-you" || status.kind === "your-turn" || status.kind === "failed";
                return (
                  <button
                    type="button"
                    role="option"
                    id={optionDomId(index)}
                    aria-selected={state.selectedSessionKey === session.sessionKey}
                    className={index === activeIndex ? "sessions-result active" : "sessions-result"}
                    key={session.sessionKey}
                    tabIndex={-1}
                    onClick={() => {
                      onActiveSessionKeyChange(session.sessionKey);
                      onSelectSession(session);
                    }}
                  >
                    <span className="sessions-result__program" role="img" aria-label={program} title={program}>
                      <TileKindIcon kind={kind} size={kind === "codex" ? 16 : 14} />
                    </span>
                    <span className="sessions-result__title" title={session.title}>{session.title}</span>
                    <time
                      className="sessions-result__age"
                      dateTime={new Date(session.updatedAt).toISOString()}
                      title={sessionDateTimeLabel(session.updatedAt) ?? undefined}
                    >
                      {group.label === "Today" ? timeOfDay.format(session.updatedAt) : sessionAgeShort(session.updatedAt, now)}
                    </time>
                    <span className="sessions-result__meta">
                      <span className="sessions-result__project" title={project}>{project}</span>
                      <span aria-hidden="true">
                        {signal ? <SessionStatusGlyph kind={status.kind} label={status.label} size={12} /> : "·"}
                      </span>
                      <span data-state={status.kind}>{status.label.charAt(0).toUpperCase() + status.label.slice(1)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        {state.selectedProjectId === "all" && projection.technicalRunCount > 0 && (
          <details className="sessions-navigator__maintenance">
            <summary>
              {projection.technicalRunCount} internal run{projection.technicalRunCount === 1 ? "" : "s"} hidden
            </summary>
            <p>These records could not be attached to a verified parent session.</p>
          </details>
        )}
        {(state.pageIndex > 0 || hasNextPage) && (
          <nav className="sessions-navigator__pagination" aria-label="Session result pages">
            <button type="button" disabled={state.pageIndex === 0} onClick={() => onStatePatch({ pageIndex: Math.max(0, state.pageIndex - 1), navigatorScrollTop: 0 })}>Previous</button>
            <span>Page {state.pageIndex + 1}</span>
            <button type="button" disabled={!hasNextPage} onClick={() => onStatePatch({ pageIndex: state.pageIndex + 1, navigatorScrollTop: 0 })}>Next</button>
          </nav>
        )}
      </aside>
    </>
  );
}

function optionDomId(index: number): string {
  return `sessions-option-${index}`;
}

function isFreeChatsWorkspace(workspace: SessionsProjectInput): boolean {
  return isFreeChatPath(workspace.rootPath ?? "");
}
