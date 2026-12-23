import type { TerminalFileChange } from "../shared/terminal-ipc";
import { PAGE_PATH, VIEWABLE_FILE_PATH } from "../shared/workspace-ipc";
import { sessionFolder } from "./workspace-path-matching";
import type { SessionTile } from "./session-state";

/** A file as a terminal or an agent named it, with the folder a relative path starts from. */
export type PanelFile = { path: string; cwd: string };
/** A page runs in a frame, a file (image or PDF) is drawn, code is read as text. */
export type PanelView = "page" | "file" | "code";
export type CsvViewState = { raw: boolean; selected: number | null };
export type PanelTab = PanelFile & { view: PanelView; csv?: CsvViewState };

export function panelKey(session: Pick<SessionTile, "id" | "workspaceId" | "cwd" | "workTree">): string {
  return JSON.stringify([session.workspaceId, session.id, sessionFolder(session).replace(/^\/private\/var\//, "/var/")]);
}

/**
 * What the user did with a session's panel beside the terminal. Page tabs come from the agent's changed files; file
 * and code tabs are the ones the user opened (`opened`, in the order opened). A closed page stays closed until the
 * agent edits it again (`closedPages` holds the edit it was closed at). `active` is the tab picked last, with the page
 * edit it was picked at; `hidden` keeps every tab but shows Details or Preview instead.
 */
export type PagePanelState = {
  opened?: PanelTab[];
  order?: string[];
  closedPages?: Record<string, string>;
  active?: { key: string; lastEdit: string };
  hidden?: boolean;
};

export type PagePanelView = { tabs: PanelTab[]; active: PanelTab | null };

/** The pages among a session's changed files, in the order of last edit (the one edited last at the end). */
export function agentPages(files: readonly TerminalFileChange[] | undefined): TerminalFileChange[] {
  return (files ?? []).filter((file) => PAGE_PATH.test(file.path));
}

/** An edit changes a file's counts, so path and counts together name one edit. */
export function lastPageEdit(pages: readonly TerminalFileChange[]): string {
  const last = pages.at(-1);
  return last ? `${last.path}\n${last.additions}\n${last.deletions}` : "";
}

function pageEdit(page: TerminalFileChange): string {
  return `${page.additions}\n${page.deletions}`;
}

/** Codex may name a file relative to the session's folder; one file is one tab however it was named. */
export function tabKey(tab: PanelTab): string {
  return `${tab.view}\n${filePathOf(tab)}`;
}

/** A tab's file as one absolute path; macOS names temp folders both /var/… and /private/var/…. */
export function filePathOf(file: PanelFile): string {
  const absolute = file.path.startsWith("/") || file.path.startsWith("~/");
  return (absolute ? file.path : `${file.cwd.replace(/\/+$/, "")}/${file.path}`).replace(/^\/private\//, "/");
}

/**
 * The tabs and the one shown, or no tab shown while hidden. With nothing picked the page edited last shows, so the
 * panel opens with the agent's first page. An agent's page edit takes the panel only while a page is showing: an
 * opened image or code stays put, and a page the user closed comes back as a tab without taking the panel.
 */
export function pagePanelView(
  files: readonly TerminalFileChange[] | undefined,
  folder: string,
  state: PagePanelState | undefined,
): PagePanelView {
  const pages = agentPages(files);
  const pageTabs: PanelTab[] = pages
    .filter((page) => state?.closedPages?.[page.path] !== pageEdit(page))
    .map((page) => ({ view: "page" as const, path: page.path, cwd: folder }))
    .sort((a, b) => fileName(a.path).localeCompare(fileName(b.path)));
  const tabs = [...pageTabs, ...(state?.opened ?? [])];
  if (state?.order) {
    const rank = new Map(state.order.map((key, index) => [key, index]));
    tabs.sort((a, b) => (rank.get(tabKey(a)) ?? rank.size) - (rank.get(tabKey(b)) ?? rank.size));
  }
  if (state?.hidden) return { tabs, active: null };
  const lastPage = pages.at(-1);
  const lastPageTab = pageTabs.find((tab) => tab.path === lastPage?.path) ?? null;
  const picked = state?.active ? tabs.find((tab) => tabKey(tab) === state.active!.key) : undefined;
  if (picked && (picked.view !== "page" || !lastPageTab || state!.active!.lastEdit === lastPageEdit(pages))) {
    return { tabs, active: picked };
  }
  return { tabs, active: lastPageTab ?? picked ?? tabs.at(-1) ?? null };
}

/** Shows a tab, adding an opened file or code at the end (once), or bringing back a closed page. */
export function openTab(state: PagePanelState | undefined, files: readonly TerminalFileChange[] | undefined, tab: PanelTab): PagePanelState {
  const key = tabKey(tab);
  const closedPages = { ...state?.closedPages };
  if (tab.view === "page") delete closedPages[tab.path];
  const opened = [...state?.opened ?? []];
  if (tab.view !== "page") {
    const index = opened.findIndex((item) => tabKey(item) === key);
    if (index === -1) opened.push(tab);
    else opened[index] = { ...opened[index], ...tab };
  }
  return {
    opened,
    ...(state?.order && { order: state.order }),
    closedPages,
    active: { key, lastEdit: lastPageEdit(agentPages(files)) },
  };
}

/** Closes one tab; the shown tab stays unless it was the one closed, then its neighbour shows. The last one hides the panel. */
export function closeTab(
  state: PagePanelState | undefined,
  files: readonly TerminalFileChange[] | undefined,
  folder: string,
  tab: PanelTab,
): PagePanelState {
  const key = tabKey(tab);
  const { tabs, active } = pagePanelView(files, folder, { ...state, hidden: false });
  const page = tab.view === "page" ? agentPages(files).find((item) => item.path === tab.path) : undefined;
  const next: PagePanelState = {
    ...(state?.order && { order: state.order.filter(item => item !== key) }),
    opened: (state?.opened ?? []).filter((item) => tabKey(item) !== key),
    closedPages: page ? { ...state?.closedPages, [page.path]: pageEdit(page) } : { ...state?.closedPages },
  };
  const remaining = tabs.filter((item) => tabKey(item) !== key);
  if (remaining.length === 0) return { ...next, hidden: true };
  const index = tabs.findIndex((item) => tabKey(item) === key);
  const shown = active && tabKey(active) !== key ? active : remaining[Math.min(Math.max(index, 0), remaining.length - 1)]!;
  return { ...next, active: { key: tabKey(shown), lastEdit: lastPageEdit(agentPages(files)) }, ...(state?.hidden ? { hidden: true } : {}) };
}

export function movePanelTab(tabs: readonly PanelTab[], from: string, onto: string): string[] {
  const order = tabs.map(tabKey);
  const start = order.indexOf(from);
  const end = order.indexOf(onto);
  if (start >= 0 && end >= 0) {
    order.splice(start, 1);
    order.splice(end, 0, from);
  }
  return order;
}

export function updatePanelPaths(
  state: PagePanelState | undefined, files: readonly TerminalFileChange[] | undefined, folder: string,
  from: string, to: string | null,
): PagePanelState | undefined {
  const { tabs, active } = pagePanelView(files, folder, { ...state, hidden: false });
  const source = filePathOf({ path: from, cwd: folder });
  const affected = tabs.filter(tab => filePathOf(tab) === source || filePathOf(tab).startsWith(source + "/"));
  if (!affected.length) return state;
  let next = state;
  for (const tab of affected) {
    if (!to || tab.view === "page") next = closeTab(next, files, folder, tab);
  }
  if (!to) return next;
  const moved = (tab: PanelTab): PanelTab => {
    if (!affected.includes(tab)) return tab;
    const path = to + filePathOf(tab).slice(source.length);
    return { ...tab, path, view: VIEWABLE_FILE_PATH.test(path) ? "file" : "code" };
  };
  const opened = new Map(tabs.filter(tab => tab.view !== "page" || affected.includes(tab)).map(tab => {
    const item = moved(tab);
    return [tabKey(item), item];
  }));
  return {
    ...next, opened: [...opened.values()], hidden: !!state?.hidden,
    ...(state?.order && { order: tabs.map(tab => tabKey(moved(tab))) }),
    ...(active && { active: { key: tabKey(moved(active)), lastEdit: lastPageEdit(agentPages(files)) } }),
  };
}

export function hidePanel(state: PagePanelState | undefined): PagePanelState {
  return { ...state, hidden: true };
}

export function showPanel(state: PagePanelState | undefined): PagePanelState {
  return { ...state, hidden: false };
}

export function fileName(filePath: string): string {
  return filePath.split("/").at(-1) ?? filePath;
}
