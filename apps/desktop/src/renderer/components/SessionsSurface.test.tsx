import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRANSCRIPT_TEXT_LIMIT,
  type ExternalSessionSummary,
  type SessionsApi,
  type SessionsProjectInput,
  type TranscriptBlock,
  type TranscriptPage,
} from "../../shared/sessions-ipc";
import type { TerminalApi, TerminalSessionSnapshot } from "../../shared/terminal-ipc";
import type { SessionTile } from "../session-state";
import {
  createInitialSessionsViewState,
  type SessionsViewState,
} from "../sessions-view-state";
import { defaults, PreferencesContext } from "../preferences";
import type { ArchiveMarks } from "../session-archive";
import { SessionsSurface, type SessionsSurfaceProps } from "./SessionsSurface";

const workspaces: SessionsProjectInput[] = [
  { id: "A", label: "Alfred", rootPath: "/Users/sample/Desktop/Alfred" },
];

function managedSession(index: number, overrides: Partial<SessionTile> = {}): SessionTile {
  return {
    id: `managed-${index}`,
    runtimeId: `runtime-${index}`,
    title: index === 0 ? "Atlas navigator" : `Managed session ${index}`,
    workspaceId: "A",
    cwd: "/Users/sample/Desktop/Alfred",
    source: "manual",
    stage: "live",
    runtimeStatus: "live",
    agentKind: "codex",
    command: "codex",
    createdAt: Date.now() - index,
    ...overrides,
  };
}

function startingCodexSession() {
  return managedSession(0, {
    initialBuffer: "Codex starting",
    resumeTarget: { agentKind: "codex", sessionId: "content-0", source: "codex-session-index" },
  });
}

function externalSession(index: number, overrides: Partial<ExternalSessionSummary> = {}): ExternalSessionSummary {
  return {
    sessionKey: `external-codex:summary-${index}`,
    lineageKey: `external-codex:lineage-${index}`,
    contentSessionKey: `external-codex:content-${index}`,
    source: "external-codex",
    kind: "codex",
    title: `External session ${index}`,
    project: { id: "A", label: "Alfred" },
    locationLabel: "Alfred",
    updatedAt: Date.now() - index,
    lifecycle: "resumable",
    ...overrides,
  };
}

function transcriptPage(
  sessionKey: string,
  blocks: TranscriptBlock[],
  overrides: Partial<TranscriptPage> = {},
): TranscriptPage {
  return {
    sessionKey,
    blocks,
    nextCursor: null,
    revision: "revision-1",
    partial: false,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function createSessionsApi(): SessionsApi {
  return {
    listExternalSessions: vi.fn().mockResolvedValue({ sessions: [], nextCursor: null, total: 0 }),
    releaseListSnapshot: vi.fn().mockResolvedValue(undefined),
    resolveExternalSession: vi.fn().mockResolvedValue({ kind: "none" }),
    readTranscriptPage: vi.fn().mockResolvedValue(transcriptPage("empty", [])),
    readTranscript: vi.fn().mockResolvedValue([]),
    getDiagnostics: vi.fn().mockResolvedValue({
      cachedSessionCount: 0,
      decodedTranscriptBytes: 0,
      summaryCount: 0,
      summaryBytes: 0,
    }),
  };
}

function createTerminalApi(snapshots: TerminalSessionSnapshot[] = []): Pick<TerminalApi, "snapshot"> {
  return {
    snapshot: vi.fn(async ({ id }) => snapshots.find((snapshot) => snapshot.id === id) ?? null),
  };
}

const baseProps = {
  armedRecoverySessionIds: new Set<string>(),
  externalSessions: [],
  externalSessionsError: null,
  loadingExternalSessions: false,
  marks: {},
  sessions: [],
  sessionsApi: createSessionsApi(),
  terminalApi: createTerminalApi(),
  workspaces,
  onBackToWork: vi.fn(),
  onPrimaryAction: vi.fn(),
  onRefreshExternalSessions: vi.fn(),
} satisfies Omit<SessionsSurfaceProps, "now" | "onMarksChange" | "state" | "onStateChange">;

function renderSurface(
  overrides: Partial<Omit<SessionsSurfaceProps, "onMarksChange" | "state" | "onStateChange">> = {},
  initialState: SessionsViewState = createInitialSessionsViewState(),
) {
  const props = { now: Date.now(), ...baseProps, ...overrides };
  let currentState = initialState;

  function Harness(changes: Partial<typeof props>) {
    const [state, setState] = useState(initialState);
    currentState = state;
    const [marks, setMarks] = useState<ArchiveMarks>(props.marks);
    return (
      <PreferencesContext value={{ prefs: { ...defaults, autoArchive: "Never" }, update: () => undefined, error: false }}>
        <SessionsSurface {...props} {...changes} marks={marks} onMarksChange={setMarks} state={state} onStateChange={setState} />
      </PreferencesContext>
    );
  }

  const view = render(<Harness />);
  return {
    ...view,
    getState: () => currentState,
    showExternalSessions: (externalSessions: ExternalSessionSummary[]) =>
      view.rerender(<Harness externalSessions={externalSessions} loadingExternalSessions={false} />),
  };
}

beforeEach(() => {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({
    matches: false,
    media: "(prefers-reduced-motion: reduce)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SessionsSurface", () => {
  it("groups sessions by day and identifies the program, time, project and state", () => {
    const day = 24 * 60 * 60_000;
    renderSurface({
      externalSessions: [externalSession(0, {
        title: "Review Alfred navigation",
        snippet: "Review Alfred navigation",
        updatedAt: Date.now() - 3 * day,
      })],
      sessions: [managedSession(1, {
        title: "Parked refactor",
        runtimeStatus: "restored",
        createdAt: Date.now() - 20 * day,
        agentKind: "claude",
        command: "claude",
        args: ["--model", "deepseek-chat"],
      }), managedSession(2, {
        title: "Check import",
        agentKind: "shell",
        command: "/bin/zsh",
        detectedAgentKind: "gemini",
        runtimeStatus: "error",
        createdAt: Date.now(),
      })],
    });

    const navigator = screen.getByRole("complementary", { name: "History" });
    // The rail owns the way back and the surface name; the list starts at the search field.
    expect(within(navigator).queryByRole("button", { name: "Back to Work" })).not.toBeInTheDocument();
    expect(within(navigator).queryByText("History", { selector: "strong" })).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Session count" })).toHaveTextContent("3");

    const results = screen.getByRole("listbox", { name: "Session results" });
    const thisWeek = within(within(results).getByRole("group", { name: "This week" })).getByRole("option");
    expect(within(thisWeek).getAllByText("Review Alfred navigation")).toHaveLength(1);
    expect(within(thisWeek).getByRole("img", { name: "Codex CLI" })).toBeVisible();
    expect(thisWeek.querySelector("time")).toHaveTextContent("3d");
    expect(within(thisWeek).getByText("Alfred")).toBeVisible();
    expect(within(thisWeek).getByText("Done")).toBeVisible();

    const earlier = within(within(results).getByRole("group", { name: "Earlier" })).getByRole("option");
    expect(earlier).toHaveTextContent("Parked refactor");
    expect(within(earlier).getByRole("img", { name: "DeepSeek" })).toBeVisible();
    expect(earlier.querySelector("time")).toHaveTextContent("2w");
    expect(within(earlier).getByText("Asleep")).toBeVisible();

    const today = within(within(results).getByRole("group", { name: "Today" })).getByRole("option");
    expect(within(today).getByRole("img", { name: "Gemini" })).toBeVisible();
    expect(within(today).getByText("Failed")).toBeVisible();
    expect(today.querySelector("time")).toHaveTextContent(/^\d{2}:\d{2}$/);
  });

  it("leaves drafts out of the archive: a plan item has not run", () => {
    const { runtimeStatus: _neverStarted, ...draft } = managedSession(1, { title: "Only planned", stage: "staged" });
    renderSurface({
      sessions: [managedSession(0, { title: "Ran once" }), draft],
    });

    expect(screen.getByRole("option", { name: /Ran once/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Only planned/ })).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Session count" })).toHaveTextContent("1");
  });

  it("integrates project scope into Conversations without a second project rail", async () => {
    const user = userEvent.setup();
    const scopedWorkspaces: SessionsProjectInput[] = [
      ...workspaces,
      { id: "B", label: "ClientApp", rootPath: "/Users/sample/Desktop/ClientApp" },
      { id: "FREE", label: "Free Chat", rootPath: "/Users/sample/Documents/Codex" },
      { id: "EMPTY", label: "Project 99" },
    ];
    renderSurface({
      workspaces: scopedWorkspaces,
      sessions: [
        managedSession(0, { title: "Alfred architecture" }),
        managedSession(1, {
          title: "Client release",
          workspaceId: "B",
          cwd: "/Users/sample/Desktop/ClientApp",
        }),
      ],
    });

    expect(screen.queryByRole("navigation", { name: "Projects" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Filters" }));
    const projectScope = screen.getByRole("combobox", { name: "Project scope" });
    expect(within(projectScope).getByRole("option", { name: "all projects" })).toBeInTheDocument();
    expect(within(projectScope).getByRole("option", { name: "ClientApp" })).toBeInTheDocument();
    expect(within(projectScope).getByRole("option", { name: "Free Chats" })).toBeInTheDocument();
    expect(within(projectScope).queryByRole("option", { name: "Project 99" })).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Session count" })).toHaveTextContent("2");
    expect(screen.getByRole("listbox", { name: "Session results" })).toBeVisible();
    expect(screen.getByRole("main", { name: "Session reader" })).toBeVisible();
    expect(within(screen.getByRole("listbox", { name: "Session results" })).getAllByRole("option")).toHaveLength(2);

    await user.selectOptions(projectScope, "B");
    expect(screen.getByRole("option", { name: /Client release/ })).toBeVisible();
    expect(screen.queryByRole("option", { name: /Alfred architecture/ })).not.toBeInTheDocument();
    expect(within(screen.getByRole("listbox", { name: "Session results" })).queryByRole("heading", { name: "ClientApp" })).not.toBeInTheDocument();
  });

  it("switches source with the canvas tabs and offers no time filter", async () => {
    const user = userEvent.setup();
    const view = renderSurface({
      sessions: [managedSession(0)],
      externalSessions: [
        externalSession(0),
        externalSession(1, {
          sessionKey: "external-claude:summary-1",
          lineageKey: "external-claude:lineage-1",
          contentSessionKey: "external-claude:content-1",
          source: "external-claude",
          kind: "claude",
          title: "Claude Code conversation",
        }),
      ],
    });

    await user.click(screen.getByRole("button", { name: "Filters" }));
    const tabs = screen.getByRole("tablist", { name: "Source" });
    expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["All", "From Alfred", "Codex CLI", "Claude Code"]);
    expect(within(tabs).getByRole("tab", { name: "All" })).toHaveAttribute("aria-selected", "true");
    // The source tabs filter the one results list, so each of them controls it.
    const resultsId = screen.getByRole("listbox", { name: "Session results" }).id;
    expect(resultsId).not.toBe("");
    for (const tab of within(tabs).getAllByRole("tab")) expect(tab).toHaveAttribute("aria-controls", resultsId);
    // Day groups replace the time filter, and the source choice is no longer a select.
    expect(screen.queryByRole("combobox", { name: "Session source" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Session time range" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("listbox", { name: "Session results" })).getAllByRole("option")).toHaveLength(3);

    // Each tool's tab lists only its own transcripts.
    await user.click(within(tabs).getByRole("tab", { name: "Claude Code" }));
    expect(view.getState().source).toBe("external-claude");
    expect(within(screen.getByRole("listbox", { name: "Session results" })).getAllByRole("option").map((option) => option.textContent))
      .toEqual([expect.stringContaining("Claude Code conversation")]);
    expect(within(screen.getByRole("option", { name: /Claude Code conversation/ })).getByRole("img", { name: "Claude Code" })).toBeVisible();

    await user.click(within(tabs).getByRole("tab", { name: "Codex CLI" }));
    expect(view.getState().source).toBe("external-codex");
    expect(view.getState().pageIndex).toBe(0);
    expect(within(tabs).getByRole("tab", { name: "Codex CLI" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("option", { name: /External session 0/ })).toBeVisible();
    expect(screen.queryByRole("option", { name: /Atlas navigator/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /Claude Code conversation/ })).not.toBeInTheDocument();

    await user.click(within(tabs).getByRole("tab", { name: "From Alfred" }));
    expect(view.getState().source).toBe("managed");
    expect(screen.getByRole("option", { name: /Atlas navigator/ })).toBeVisible();
    expect(screen.queryByRole("option", { name: /External session 0/ })).not.toBeInTheDocument();
  });

  it("preserves an included selection and chooses the first result only after scope excludes it", async () => {
    const user = userEvent.setup();
    const scopedWorkspaces: SessionsProjectInput[] = [
      ...workspaces,
      { id: "B", label: "ClientApp", rootPath: "/Users/sample/Desktop/ClientApp" },
    ];
    const view = renderSurface({
      workspaces: scopedWorkspaces,
      sessions: [
        managedSession(0, { title: "Alfred architecture", initialBuffer: "Alfred evidence", runtimeStatus: "restored" }),
        managedSession(1, {
          title: "Client release",
          workspaceId: "B",
          cwd: "/Users/sample/Desktop/ClientApp",
          initialBuffer: "Client evidence",
          runtimeStatus: "restored",
        }),
      ],
    });

    await user.click(screen.getByRole("option", { name: /Alfred architecture/ }));
    expect(await screen.findByRole("article", { name: /Alfred architecture/ })).toHaveTextContent("Alfred evidence");
    await user.click(screen.getByRole("button", { name: "Filters" }));
    const projectScope = screen.getByRole("combobox", { name: "Project scope" });

    await user.selectOptions(projectScope, "A");
    expect(view.getState().selectedSessionKey).toBe("managed:managed-0");
    expect(screen.getByRole("article", { name: /Alfred architecture/ })).toHaveTextContent("Alfred evidence");

    await user.selectOptions(projectScope, "B");
    expect(screen.getByRole("option", { name: /Client release/ })).toBeVisible();
    await waitFor(() => expect(view.getState().selectedSessionKey).toBe("managed:managed-1"));
    expect(await screen.findByRole("article", { name: /Client release/ })).toHaveTextContent("Client evidence");
  });

  it("keeps orphaned delegated runs out of conversations and behind one maintenance disclosure", () => {
    const orphan = externalSession(7, {
      lineageKey: "external-codex:missing-parent",
      parentContentSessionKey: "external-codex:missing-parent",
      title: "Internal delegated task",
    });
    renderSurface({ externalSessions: [orphan] });

    expect(screen.queryByRole("option", { name: /Internal delegated task/ })).not.toBeInTheDocument();
    const disclosure = screen.getByText("1 internal run hidden").closest("details");
    expect(disclosure).not.toHaveAttribute("open");
    expect(within(disclosure as HTMLElement).getByText(/could not be attached to a verified parent session/i)).toBeInTheDocument();
  });

  it("mounts the Sessions workspace with focused search and at most 80 options", () => {
    renderSurface({
      sessions: Array.from({ length: 90 }, (_, index) => managedSession(index)),
    });

    const surface = screen.getByRole("region", { name: "History" });
    const results = screen.getByRole("listbox", { name: "Session results" });
    const firstOption = within(results).getAllByRole("option")[0];
    expect(surface).toBeVisible();
    expect(results).toHaveClass("sessions-results");
    expect(firstOption).toHaveClass("sessions-result", "active");
    expect(firstOption).toHaveAttribute("aria-selected", "false");
    expect(screen.getByText("Choose a session from the list.")).toBeInTheDocument();
    expect(surface.querySelector(".sessions-navigator__results")).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search sessions" })).toHaveFocus();
    expect(within(screen.getByRole("listbox", { name: "Session results" })).getAllByRole("option")).toHaveLength(80);
    expect(screen.queryByText(/Observatory/)).not.toBeInTheDocument();
  });

  it("keeps scope and count in the History header above both columns", async () => {
    renderSurface({ sessions: [managedSession(0)] });

    const navigator = screen.getByRole("complementary", { name: "History" });
    const heading = screen.getByRole("heading", { name: "History" });
    const scopeControls = within(heading.closest("header")!).getByRole("group", { name: "Session scope controls" });
    expect(within(scopeControls).queryByRole("combobox", { name: "Project scope" })).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Filters" }));
    expect(within(scopeControls).getByRole("combobox", { name: "Project scope" })).toBeVisible();
    expect(within(scopeControls).getByRole("status", { name: "Session count" })).toHaveTextContent("1");
    expect(screen.getByRole("listbox", { name: "Session results" }).parentElement).toBe(navigator);
    expect(screen.getByRole("region", { name: "History" }).querySelectorAll(".sessions-reader")).toHaveLength(1);
  });

  it("loads structured external messages only after selection and keeps explicit roles", async () => {
    const user = userEvent.setup();
    const sessionsApi = createSessionsApi();
    vi.mocked(sessionsApi.readTranscriptPage).mockResolvedValueOnce(transcriptPage(
      "external-codex:content-0",
      [
        { id: "user-1", kind: "message", role: "user", text: "Please ship Atlas" },
        { id: "assistant-1", kind: "message", role: "assistant", text: "Atlas is ready" },
      ],
    ));
    renderSurface({ externalSessions: [externalSession(0, { title: "Atlas review" })], sessionsApi });

    expect(sessionsApi.readTranscriptPage).not.toHaveBeenCalled();
    await user.click(screen.getByRole("option", { name: /Atlas review/ }));

    const article = await screen.findByRole("article", { name: /Atlas review/ });
    expect(article).toHaveTextContent("You");
    expect(within(article).getByRole("region", { name: "Transcript" })).toHaveTextContent("Codex");
    expect(article.querySelector(".sessions-transcript__branch")).toBeNull();
    expect(sessionsApi.readTranscriptPage).toHaveBeenCalledWith({ sessionKey: "external-codex:content-0" });
  });

  it("keeps the Reader focused on the conversation and reveals provenance in Run details", async () => {
    const user = userEvent.setup();
    const sessionsApi = createSessionsApi();
    vi.mocked(sessionsApi.readTranscriptPage).mockResolvedValueOnce(transcriptPage(
      "external-codex:content-0",
      [{ id: "assistant-1", kind: "message", role: "assistant", text: "Ready to resume" }],
    ));
    renderSurface({
      externalSessions: [externalSession(0, {
        title: "Resume the Alfred redesign",
        branch: "sessions-single-column",
        model: "gpt-5.6-sol",
        delegatedRunCount: 3,
      })],
      sessionsApi,
    });

    await user.click(screen.getByRole("option", { name: /Resume the Alfred redesign/ }));
    expect(await screen.findByText("Ready to resume")).toBeInTheDocument();
    const article = screen.getByRole("article", { name: "Resume the Alfred redesign" });
    expect(within(article).getByRole("heading", { level: 2 })).toHaveTextContent("Resume the Alfred redesign");
    expect(within(article).getByText("sessions-single-column")).toBeVisible();
    expect(article).toHaveTextContent("Codex CLI");
    expect(within(article).getByRole("region", { name: "Transcript" })).toHaveTextContent("Ready to resume");
    expect(screen.queryByRole("navigation", { name: "Session breadcrumb" })).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "Run details" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Run details" })).not.toBeInTheDocument();

    const trigger = screen.getByRole("button", { name: "Run details" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", "sessions-run-details");
    const details = screen.getByRole("complementary", { name: "Run details" });
    expect(details).toHaveAttribute("id", "sessions-run-details");
    expect(within(details).getByRole("button", { name: "Close Run details" })).toHaveFocus();
    expect(document.querySelector(".sessions-run-details__backdrop")).not.toBeInTheDocument();
    expect(details).toHaveTextContent("Codex CLI");
    expect(details).toHaveTextContent("sessions-single-column");
    expect(details).toHaveTextContent("gpt-5.6-sol");
    expect(details).toHaveTextContent("3 internal runs");
    expect(within(details).getByRole("button", { name: "Raw transcript" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
  });

  it("closes integrated Run details before leaving Sessions and restores trigger focus", async () => {
    const user = userEvent.setup();
    const onBackToWork = vi.fn();
    renderSurface({
      onBackToWork,
      sessions: [managedSession(0, {
        runtimeStatus: "restored",
        initialBuffer: "Reader evidence",
      })],
    });

    await user.click(screen.getByRole("option", { name: /Atlas navigator/ }));
    const trigger = screen.getByRole("button", { name: "Run details" });
    await user.click(trigger);
    const details = screen.getByRole("complementary", { name: "Run details" });

    fireEvent.keyDown(details, { key: "Escape" });

    expect(screen.queryByRole("complementary", { name: "Run details" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(onBackToWork).not.toHaveBeenCalled();

    await user.click(trigger);
    await user.click(within(
      screen.getByRole("complementary", { name: "Run details" }),
    ).getByRole("button", { name: "Done" }));
    expect(trigger).toHaveFocus();
  });

  it("closes Run details when the selected conversation changes", async () => {
    const user = userEvent.setup();
    renderSurface({
      sessions: [
        managedSession(0, { runtimeStatus: "restored", initialBuffer: "First" }),
        managedSession(1, { runtimeStatus: "restored", initialBuffer: "Second" }),
      ],
    });

    await user.click(screen.getByRole("option", { name: /Atlas navigator/ }));
    await user.click(screen.getByRole("button", { name: "Run details" }));
    expect(screen.getByRole("complementary", { name: "Run details" })).toBeInTheDocument();

    await user.click(screen.getByRole("option", { name: /Managed session 1/ }));

    expect(screen.queryByRole("complementary", { name: "Run details" })).not.toBeInTheDocument();
    expect(await screen.findByRole("article", { name: /Managed session 1/ }))
      .toHaveTextContent("Second");
  });

  it("keeps delegated work collapsed and reloads source evidence only when Raw transcript is requested", async () => {
    const user = userEvent.setup();
    const sessionsApi = createSessionsApi();
    vi.mocked(sessionsApi.readTranscriptPage)
      .mockResolvedValueOnce(transcriptPage("external-codex:content-0", [
        { id: "clean", kind: "message", role: "user", text: "Meaningful request" },
      ]))
      .mockResolvedValueOnce(transcriptPage("external-codex:content-0", [
        { id: "raw", kind: "message", role: "system", text: "Raw bootstrap context" },
      ]));
    renderSurface({
      externalSessions: [externalSession(0, { title: "Parent conversation", delegatedRunCount: 4 })],
      sessionsApi,
    });

    await user.click(screen.getByRole("option", { name: /Parent conversation/ }));
    expect(await screen.findByText("Meaningful request")).toBeInTheDocument();
    expect(screen.queryByText(/Delegated work/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Run details" }));
    const details = screen.getByRole("complementary", { name: "Run details" });
    expect(details).toHaveTextContent("4 internal runs");
    await user.click(within(details).getByRole("button", { name: "Raw transcript" }));
    expect(screen.queryByRole("complementary", { name: "Run details" })).not.toBeInTheDocument();
    expect(document.querySelector(".sessions-reader__scroll")).toHaveFocus();
    expect(await screen.findByText("Raw bootstrap context")).toBeInTheDocument();
    expect(sessionsApi.readTranscriptPage).toHaveBeenNthCalledWith(2, {
      sessionKey: "external-codex:content-0",
      mode: "raw",
    });
  });

  it("reads a managed and external merged session through one content key while keeping the Codex title", async () => {
    const user = userEvent.setup();
    const sessionsApi = createSessionsApi();
    const terminalApi = createTerminalApi();
    const exactCodexTitle = "Dokończ  plan na branchu — dokładna nazwa Codexa";
    vi.mocked(sessionsApi.readTranscriptPage).mockResolvedValueOnce(transcriptPage(
      "external-codex:content-0",
      [{ id: "user-1", kind: "message", role: "user", text: "Merged question" }],
    ));
    renderSurface({
      externalSessions: [externalSession(0, { title: exactCodexTitle, branch: "feature/restore" })],
      sessions: [managedSession(0, {
        title: "Merged managed session",
        resumeTarget: {
          agentKind: "codex",
          sessionId: "content-0",
          source: "codex-session-index",
        },
      })],
      sessionsApi,
      terminalApi,
    });

    await user.click(screen.getByRole("option", { name: /Dokończ plan na branchu/ }));
    const article = await screen.findByRole("article", { name: /Dokończ plan na branchu/ });
    expect(article).toHaveTextContent("Merged question");
    expect(article).toHaveTextContent("Alfred · Codex");
    expect(within(article).getByText("feature/restore")).toBeVisible();
    expect(article).toHaveTextContent("You");
    expect(terminalApi.snapshot).not.toHaveBeenCalled();
    expect(sessionsApi.readTranscriptPage).toHaveBeenNthCalledWith(1, {
      sessionKey: "external-codex:content-0",
    });
  });

  it("replaces scrollback when a conversation is linked after selection and keeps Raw on refresh", async () => {
    const user = userEvent.setup();
    const sessionsApi = createSessionsApi();
    vi.mocked(sessionsApi.readTranscriptPage)
      .mockResolvedValueOnce(transcriptPage("external-codex:content-0", [
        { id: "reply", kind: "message", role: "assistant", text: "Build complete" },
      ]))
      .mockResolvedValueOnce(transcriptPage("external-codex:content-0", [
        { id: "raw", kind: "message", role: "system", text: "Build context" },
      ]));
    const view = renderSurface({
      sessionsApi,
      loadingExternalSessions: true,
      sessions: [startingCodexSession()],
    });

    await user.click(screen.getByRole("option", { name: /Atlas navigator/ }));
    expect(await screen.findByText("Codex starting")).toBeVisible();
    view.showExternalSessions([externalSession(0)]);
    expect(await screen.findByText("Build complete")).toBeVisible();
    expect(screen.queryByText("Codex starting")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Run details" }));
    await user.click(screen.getByRole("button", { name: "Raw transcript" }));
    expect(await screen.findByText("Build context")).toBeVisible();
    fireEvent.scroll(screen.getByRole("region", { name: "Transcript" }), { target: { scrollTop: 140 } });

    view.showExternalSessions([externalSession(0, { title: "Updated title" })]);
    expect(screen.getByRole("article", { name: "Updated title" })).toHaveTextContent("Build context");
    expect(screen.getByRole("region", { name: "Transcript" })).toHaveProperty("scrollTop", 140);
    expect(view.getState().readerMode).toBe("raw");
    expect(sessionsApi.readTranscriptPage).toHaveBeenCalledTimes(2);
  });

  it("copies the whole conversation, not only the messages the reader shows", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const sessionsApi = createSessionsApi();
    const answer = { id: "2", kind: "message" as const, role: "assistant" as const, text: "It is 4 to 8.\n" };
    vi.mocked(sessionsApi.readTranscriptPage).mockResolvedValue(transcriptPage("external-codex:content-0", [answer], { earlier: true }));
    vi.mocked(sessionsApi.readTranscript)
      .mockResolvedValueOnce([{ id: "1", kind: "message", role: "user", text: "Check the range" }, answer])
      .mockRejectedValueOnce(new Error("gone"));
    renderSurface({ externalSessions: [externalSession(0)], sessionsApi });

    await user.click(screen.getByRole("option", { name: /External session 0/ }));
    expect(await screen.findByText("Latest messages. Copy transcript takes the whole conversation.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Copy transcript" }));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("You:\nCheck the range\n\nCodex CLI:\nIt is 4 to 8.");
    expect(sessionsApi.readTranscript).toHaveBeenLastCalledWith({ sessionKey: "external-codex:content-0", mode: "conversation" });

    await user.click(screen.getByRole("button", { name: "Run details" }));
    await user.click(screen.getByRole("button", { name: "Raw transcript" }));
    await user.click(await screen.findByRole("button", { name: "Copy transcript" }));
    expect(await screen.findByRole("button", { name: "Couldn’t copy" })).toBeInTheDocument();
    expect(sessionsApi.readTranscript).toHaveBeenLastCalledWith({ sessionKey: "external-codex:content-0", mode: "raw" });
  });

  it("keeps loaded raw transcript blocks visible when a later page fails and can restart reading", async () => {
    const user = userEvent.setup();
    const sessionsApi = createSessionsApi();
    vi.mocked(sessionsApi.readTranscriptPage)
      .mockResolvedValueOnce(transcriptPage(
        "external-codex:content-0",
        [{ id: "latest", kind: "message", role: "assistant", text: "Latest clean messages" }],
      ))
      .mockResolvedValueOnce(transcriptPage(
        "external-codex:content-0",
        [{ id: "first", kind: "message", role: "assistant", text: "Stable first page" }],
        { nextCursor: "stale-cursor" },
      ))
      .mockRejectedValueOnce(new Error("stale cursor"))
      .mockResolvedValueOnce(transcriptPage(
        "external-codex:content-0",
        [{ id: "fresh", kind: "message", role: "assistant", text: "Fresh transcript" }],
      ));
    renderSurface({ externalSessions: [externalSession(0)], sessionsApi });

    await user.click(screen.getByRole("option", { name: /External session 0/ }));
    expect(await screen.findByText("Latest clean messages")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Run details" }));
    await user.click(within(screen.getByRole("complementary", { name: "Run details" })).getByRole("button", { name: "Raw transcript" }));
    expect(await screen.findByText("Stable first page")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Load more transcript" }));

    expect(await screen.findByText("The next transcript page could not be loaded.")).toBeInTheDocument();
    expect(screen.getByText("Stable first page")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Refresh transcript" }));
    expect(await screen.findByText("Fresh transcript")).toBeInTheDocument();
    expect(screen.queryByText("Stable first page")).not.toBeInTheDocument();
  });

  it("reads a live managed snapshot on selection as raw terminal blocks without invented roles", async () => {
    const user = userEvent.setup();
    const session = managedSession(4, { title: "Manual deploy", command: "zsh" });
    const terminalApi = createTerminalApi([{
      id: "runtime-4",
      clientId: session.id,
      title: session.title,
      source: "manual",
      workspaceId: "A",
      cwd: session.cwd,
      shell: "/bin/zsh",
      buffer: "You\nrelease output\n",
    }]);
    const view = renderSurface({ sessions: [session], terminalApi });

    await user.click(screen.getByRole("option", { name: /Manual deploy/ }));
    view.showExternalSessions([externalSession(0)]);
    const article = await screen.findByRole("article", { name: /Manual deploy/ });
    expect(article).toHaveTextContent("release output");
    expect(article).not.toHaveTextContent(/^You$/m);
    expect(within(article).getAllByTestId("transcript-block")).toHaveLength(2);
    expect(terminalApi.snapshot).toHaveBeenCalledOnce();
  });

  it("normalizes ordinary CRLF terminal output without marking it partial", async () => {
    const user = userEvent.setup();
    const session = managedSession(5, { title: "Windows line endings" });
    const terminalApi = createTerminalApi([{
      id: "runtime-5",
      clientId: session.id,
      title: session.title,
      source: "manual",
      workspaceId: "A",
      cwd: session.cwd,
      shell: "/bin/zsh",
      buffer: "first\r\nsecond\r\n",
    }]);
    renderSurface({ sessions: [session], terminalApi });

    await user.click(screen.getByRole("option", { name: /Windows line endings/ }));
    const article = await screen.findByRole("article", { name: /Windows line endings/ });
    expect(article).not.toHaveTextContent("Transcript is incomplete.");
  });

  it("keeps a managed transcript DOM to the newest 120 terminal blocks", async () => {
    const user = userEvent.setup();
    const session = managedSession(6, { title: "Bounded terminal" });
    const terminalApi = createTerminalApi([{
      id: "runtime-6",
      clientId: session.id,
      title: session.title,
      source: "manual",
      workspaceId: "A",
      cwd: session.cwd,
      shell: "/bin/zsh",
      buffer: Array.from({ length: 130 }, (_, index) => `line ${index}`).join("\n"),
    }]);
    renderSurface({ sessions: [session], terminalApi });

    await user.click(screen.getByRole("option", { name: /Bounded terminal/ }));
    const article = await screen.findByRole("article", { name: /Bounded terminal/ });
    expect(within(article).getAllByTestId("transcript-block")).toHaveLength(120);
    expect(article).not.toHaveTextContent("line 0\n");
    expect(article).toHaveTextContent("line 129");
    expect(article).toHaveTextContent("Transcript is incomplete.");
  });

  it("uses restored initialBuffer without requesting a live snapshot", async () => {
    const user = userEvent.setup();
    const terminalApi = createTerminalApi();
    const { runtimeId: _runtimeId, ...restoredSession } = managedSession(2, {
      runtimeStatus: "restored",
      initialBuffer: "restored line\n",
    });
    renderSurface({
      sessions: [restoredSession],
      terminalApi,
    });

    await user.click(within(screen.getByRole("listbox", { name: "Session results" })).getByRole("option"));
    expect(await screen.findByRole("article", { name: /Managed session 2/ })).toHaveTextContent("restored line");
    expect(terminalApi.snapshot).not.toHaveBeenCalled();
  });

  it("reads the cached final scrollback for an exited managed session", async () => {
    const user = userEvent.setup();
    const session = managedSession(3, {
      runtimeStatus: "exited",
      title: "Finished implementation",
      initialBuffer: "older renderer buffer\n",
    });
    const terminalApi = createTerminalApi([{
      id: session.runtimeId!,
      clientId: session.id,
      title: session.title,
      source: "manual",
      workspaceId: "A",
      cwd: session.cwd,
      shell: "/bin/zsh",
      buffer: "final cached result\n",
    }]);
    renderSurface({ sessions: [session], terminalApi });

    await user.click(screen.getByRole("option", { name: /Finished implementation/ }));

    expect(await screen.findByRole("article", { name: /Finished implementation/ })).toHaveTextContent(
      "final cached result",
    );
    expect(terminalApi.snapshot).toHaveBeenCalledWith({ id: session.runtimeId });
  });

  it("strips ANSI escape sequences from managed transcript buffers", async () => {
    const user = userEvent.setup();
    const terminalApi = createTerminalApi();
    const { runtimeId: _runtimeId, ...restoredSession } = managedSession(7, {
      runtimeStatus: "restored",
      title: "ANSI transcript",
      initialBuffer: "\u001b[1m\u001b[7m% \u001b[27m\u001b[1m\u001b[0mpnpm dev\nready\n",
    });

    renderSurface({
      sessions: [restoredSession],
      terminalApi,
    });

    await user.click(within(screen.getByRole("listbox", { name: "Session results" })).getByRole("option"));
    const article = await screen.findByRole("article", { name: /ANSI transcript/ });
    expect(article).toHaveTextContent("% pnpm dev");
    expect(article).toHaveTextContent("ready");
    expect(article).not.toHaveTextContent("[1m");
    expect(article).not.toHaveTextContent("[7m");
  });

  it("strips a CSI sequence that crosses the managed transcript limit", async () => {
    const user = userEvent.setup();
    const longCsi = `\u001b[${"1;".repeat(140)}1m`;
    const { runtimeId: _runtimeId, ...restoredSession } = managedSession(8, {
      runtimeStatus: "restored",
      title: "Boundary ANSI transcript",
      initialBuffer: `${longCsi}${"x".repeat(TRANSCRIPT_TEXT_LIMIT - 20)}`,
    });

    renderSurface({ sessions: [restoredSession] });

    await user.click(within(screen.getByRole("listbox", { name: "Session results" })).getByRole("option"));
    const article = await screen.findByRole("article", { name: /Boundary ANSI transcript/ });
    const block = article.querySelector("[data-testid='transcript-block']");
    expect(block).toHaveTextContent("x".repeat(100));
    expect(block).not.toHaveTextContent("1;1;1");
  });

  it("bounds managed transcript text by UTF-8 bytes without splitting a code point", async () => {
    const user = userEvent.setup();
    const { runtimeId: _runtimeId, ...restoredSession } = managedSession(9, {
      runtimeStatus: "restored",
      title: "Unicode transcript",
      initialBuffer: "🙂".repeat(TRANSCRIPT_TEXT_LIMIT),
    });
    renderSurface({ sessions: [restoredSession] });

    await user.click(screen.getByRole("option", { name: /Unicode transcript/ }));
    const block = (await screen.findByRole("article", { name: /Unicode transcript/ }))
      .querySelector("[data-testid='transcript-block']");
    const renderedText = block?.textContent ?? "";
    const transcriptText = renderedText.endsWith("\n") ? renderedText.slice(0, -1) : renderedText;
    expect(new TextEncoder().encode(transcriptText).byteLength).toBeLessThanOrEqual(TRANSCRIPT_TEXT_LIMIT);
    expect(transcriptText).not.toContain("�");
  });

  it("shows loading, no-result, and stale-refresh states without hiding managed sessions", async () => {
    const user = userEvent.setup();
    const view = renderSurface({ loadingExternalSessions: true });
    expect(screen.getByRole("status", { name: "Session count" })).toHaveTextContent("…");
    expect(screen.getByRole("searchbox", { name: "Search sessions" })).toBeInTheDocument();

    view.unmount();
    renderSurface({
      externalSessions: [],
      externalSessionsError: "Refresh failed.",
      sessions: [managedSession(1)],
    });
    expect(screen.getByText("External sessions may be incomplete.")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Managed session 1/ })).toBeInTheDocument();

    await user.type(screen.getByRole("searchbox", { name: "Search sessions" }), "no such session");
    expect(screen.getByText("No sessions match these filters")).toBeInTheDocument();
    expect(screen.queryByText("No sessions found.")).not.toBeInTheDocument();
    expect(screen.queryByRole("article")).not.toBeInTheDocument();
    expect(within(screen.getByRole("listbox", { name: "Session results" })).queryByRole("option", { selected: true })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("option", { name: /Managed session 1/ })).toBeInTheDocument();

    cleanup();
    renderSurface({
      externalSessions: [externalSession(1, { title: "Retained external result" })],
      externalSessionsError: "Refresh failed.",
    });
    expect(screen.getByText("External sessions may be incomplete.")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Retained external result/ })).toBeInTheDocument();
  });

  it("keeps empty Sessions focused on recovery until filters are useful", async () => {
    const user = userEvent.setup();
    const onBackToWork = vi.fn();
    renderSurface({
      externalSessionsError: "Session history is unavailable in this build.",
      onBackToWork,
    });

    expect(screen.queryByRole("searchbox", { name: "Search sessions" })).not.toBeInTheDocument();
    const reader = screen.getByRole("main", { name: "Session reader" });
    expect(within(reader).getByText("Codex history couldn't be loaded")).toBeInTheDocument();
    expect(screen.queryByText("No sessions found.")).not.toBeInTheDocument();

    await user.click(within(reader).getByRole("button", { name: "Go to workspace" }));
    expect(onBackToWork).toHaveBeenCalledOnce();
  });

  it("renders missing and malformed partial transcript states", async () => {
    const user = userEvent.setup();
    const sessionsApi = createSessionsApi();
    vi.mocked(sessionsApi.readTranscriptPage)
      .mockResolvedValueOnce(transcriptPage("external-codex:content-0", []))
      .mockResolvedValueOnce(transcriptPage(
        "external-codex:content-1",
        [{ id: "partial", kind: "notice", text: "Recovered fragment" }],
        { partial: true },
      ));
    renderSurface({ externalSessions: [externalSession(0), externalSession(1)], sessionsApi });

    await user.click(screen.getByRole("option", { name: /External session 0/ }));
    expect(await screen.findByText("Transcript is unavailable.")).toBeInTheDocument();

    await user.click(screen.getByRole("option", { name: /External session 1/ }));
    expect(await screen.findByText("Recovered fragment")).toBeInTheDocument();
    expect(screen.getByText("Transcript is incomplete.")).toBeInTheDocument();
  });

  it("ignores a stale transcript response after a newer selection", async () => {
    const user = userEvent.setup();
    const first = deferred<TranscriptPage>();
    const second = deferred<TranscriptPage>();
    const sessionsApi = createSessionsApi();
    vi.mocked(sessionsApi.readTranscriptPage)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const view = renderSurface({
      sessionsApi,
      loadingExternalSessions: true,
      sessions: [startingCodexSession()],
    });

    await user.click(screen.getByRole("option", { name: /Atlas navigator/ }));
    view.showExternalSessions([externalSession(0), externalSession(1)]);
    await user.click(screen.getByRole("option", { name: /External session 1/ }));
    await act(async () => {
      second.resolve(transcriptPage("external-codex:content-1", [
        { id: "new", kind: "message", role: "assistant", text: "Newest selection" },
      ]));
    });
    expect(await screen.findByText("Newest selection")).toBeInTheDocument();

    await act(async () => {
      first.resolve(transcriptPage("external-codex:content-0", [
        { id: "stale", kind: "message", role: "assistant", text: "Stale selection" },
      ]));
    });
    expect(screen.queryByText("Stale selection")).not.toBeInTheDocument();
    expect(screen.getByText("Newest selection")).toBeVisible();
  });

  it("moves along the source tabs with the arrow keys and selects one with Enter", async () => {
    const user = userEvent.setup();
    const view = renderSurface({ sessions: [managedSession(0)] });
    await user.click(screen.getByRole("button", { name: "Filters" }));
    const tabs = within(screen.getByRole("tablist", { name: "Source" })).getAllByRole("tab");
    const [all, fromAlfred, , claudeCode] = tabs;
    // The row is one Tab stop: the selected tab.
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);

    screen.getByRole("combobox", { name: "Archive asleep sessions" }).focus();
    await user.tab();
    expect(screen.getByRole("combobox", { name: "Project scope" })).toHaveFocus();
    await user.tab();
    expect(all).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(claudeCode).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(all).toHaveFocus();
    await user.keyboard("{End}");
    expect(claudeCode).toHaveFocus();
    await user.keyboard("{Home}{ArrowRight}");
    expect(fromAlfred).toHaveFocus();
    expect(view.getState().source).toBe("all");

    await user.keyboard("{Enter}");
    expect(view.getState().source).toBe("managed");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1, -1]);
  });

  it("supports Cmd/Ctrl+F, list navigation, Enter, Escape, and an untrapped Tab path", async () => {
    const user = userEvent.setup();
    const onBackToWork = vi.fn();
    const view = renderSurface({
      onBackToWork,
      sessions: [managedSession(0), managedSession(1), managedSession(2)],
      terminalApi: createTerminalApi(),
    });
    const search = screen.getByRole("searchbox", { name: "Search sessions" });
    const listbox = screen.getByRole("listbox", { name: "Session results" });
    const options = within(listbox).getAllByRole("option");

    await user.tab();
    expect(screen.getByRole("button", { name: "Filters" })).toHaveFocus();
    screen.getByRole("combobox", { name: "Archive asleep sessions" }).focus();
    await user.tab();
    expect(listbox).toHaveFocus();
    fireEvent.keyDown(listbox, { key: "End" });
    expect(listbox).toHaveAttribute("aria-activedescendant", options[2]?.id);
    fireEvent.keyDown(listbox, { key: "Home" });
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(listbox).toHaveAttribute("aria-activedescendant", options[1]?.id);
    fireEvent.keyDown(listbox, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("article", { name: /Managed session 1/ })).toBeInTheDocument());

    await user.tab();
    expect(screen.getByRole("button", { name: "Open session" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Run details" })).toHaveFocus();
    expect(view.getState().focusTarget).toBe("reader");

    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(search).toHaveFocus();
    await user.type(search, "selected text");
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(search).toHaveFocus();
    expect(search).toHaveProperty("selectionStart", 0);

    fireEvent.keyDown(screen.getByRole("region", { name: "History" }), { key: "Escape" });
    expect(onBackToWork).toHaveBeenCalledOnce();
  });

  it("restores the previous Sessions focus target instead of always stealing focus to search", () => {
    const resultView = renderSurface(
      { sessions: [managedSession(0)] },
      { ...createInitialSessionsViewState(), focusTarget: "results" },
    );
    expect(screen.getByRole("listbox", { name: "Session results" })).toHaveFocus();

    resultView.unmount();
    renderSurface(
      { sessions: [managedSession(0)] },
      {
        ...createInitialSessionsViewState(),
        focusTarget: "reader",
        selectedSessionKey: "managed:managed-0",
        readerPages: [transcriptPage("managed:managed-0", [
          { id: "saved", kind: "terminal", text: "saved" },
        ])],
      },
    );
    expect(document.querySelector(".sessions-reader__scroll")).toHaveFocus();
  });

  it("renders truthful lifecycle actions", async () => {
    const user = userEvent.setup();
    const onPrimaryAction = vi.fn();
    const live = managedSession(0, { title: "Live managed" });
    const restored = managedSession(1, {
      title: "Restored managed",
      runtimeStatus: "restored",
    });
    const mappedExternal = externalSession(0, { title: "Mapped external" });
    const untrustedExternal = externalSession(1, {
      title: "Untrusted external",
      project: { id: null, label: "External Codex" },
      lifecycle: "read-only",
    });
    const endedMapped = externalSession(2, {
      title: "Ended mapped external",
      lifecycle: "read-only",
    });
    renderSurface({
      sessions: [live, restored],
      externalSessions: [mappedExternal, untrustedExternal, endedMapped],
      onPrimaryAction,
    });

    await user.click(screen.getByRole("option", { name: /Live managed/ }));
    await user.click(screen.getByRole("button", { name: "Open session" }));
    expect(onPrimaryAction).toHaveBeenLastCalledWith(expect.objectContaining({
      action: { kind: "reveal", label: "Open session" },
      target: { workspaceId: "A", sessionId: "managed-0" },
    }));

    await user.click(screen.getByRole("option", { name: /Restored managed/ }));
    await user.click(screen.getByRole("button", { name: "Resume" }));
    expect(onPrimaryAction).toHaveBeenLastCalledWith(expect.objectContaining({
      action: { kind: "recover", label: "Resume" },
      target: { workspaceId: "A", sessionId: "managed-1" },
    }));

    await user.click(screen.getByRole("option", { name: /Mapped external/ }));
    await user.click(screen.getByRole("button", { name: "Resume" }));
    expect(onPrimaryAction).toHaveBeenLastCalledWith(expect.objectContaining({
      action: { kind: "resume-external", label: "Resume" },
      summary: expect.objectContaining({ sessionKey: mappedExternal.sessionKey }),
    }));

    await user.click(screen.getByRole("option", { name: /Untrusted external/ }));
    await user.click(screen.getByRole("button", { name: "Add Project…" }));
    expect(onPrimaryAction).toHaveBeenLastCalledWith(expect.objectContaining({
      action: { kind: "add-project", label: "Add Project…" },
      summary: expect.objectContaining({ sessionKey: untrustedExternal.sessionKey }),
    }));

    await user.click(screen.getByRole("option", { name: /Ended mapped external/ }));
    await user.click(screen.getByRole("button", { name: "Open Project" }));
    expect(onPrimaryAction).toHaveBeenLastCalledWith(expect.objectContaining({
      action: { kind: "open-project", label: "Open Project" },
      summary: expect.objectContaining({ sessionKey: endedMapped.sessionKey }),
    }));
  });

  it("makes an unsafe recovery review and confirmation visible in Sessions", async () => {
    const user = userEvent.setup();
    const onPrimaryAction = vi.fn();
    const unsafeWithAgent = managedSession(10, {
      args: ["-rf", "dist"],
      command: "rm",
      cwd: "/Users/sample/Desktop/Alfred",
      initialBuffer: "asleep output\n",
      runtimeStatus: "restored",
      title: "Unsafe recovery",
    });
    const { agentKind: _agentKind, ...unsafe } = unsafeWithAgent;

    const initial = renderSurface({ sessions: [unsafe], onPrimaryAction });
    await user.click(screen.getByRole("option", { name: /Unsafe recovery/ }));
    expect(screen.queryByRole("region", { name: "Resume review" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Review resume" }));
    expect(onPrimaryAction).toHaveBeenLastCalledWith(expect.objectContaining({
      action: { kind: "recover", label: "Review resume" },
      target: { workspaceId: "A", sessionId: "managed-10" },
    }));

    initial.unmount();
    renderSurface(
      {
        armedRecoverySessionIds: new Set(["managed-10"]),
        sessions: [unsafe],
        onPrimaryAction,
      },
      {
        ...createInitialSessionsViewState(),
        selectedSessionKey: "managed:managed-10",
        readerPages: [transcriptPage("managed:managed-10", [
          { id: "saved", kind: "terminal", text: "asleep output" },
        ])],
      },
    );

    expect(screen.getByRole("button", { name: "Confirm resume" })).toBeInTheDocument();
    const review = screen.getByRole("region", { name: "Resume review" });
    expect(review).toHaveTextContent("rm -rf dist");
    expect(review).toHaveTextContent("/Users/sample/Desktop/Alfred");
    expect(review).toHaveTextContent("rm -rf would be replayed");
  });

  it("dispatches the action captured for the selected summary even if the source object mutates later", async () => {
    const user = userEvent.setup();
    const onPrimaryAction = vi.fn();
    const untrusted = externalSession(7, {
      title: "Mutable external",
      project: { id: null, label: "External Codex" },
      lifecycle: "read-only",
    });
    renderSurface({ externalSessions: [untrusted], onPrimaryAction });

    await user.click(screen.getByRole("option", { name: /Mutable external/ }));
    const actionButton = screen.getByRole("button", { name: "Add Project…" });
    untrusted.project.id = "A";
    untrusted.lifecycle = "resumable";
    await user.click(actionButton);

    expect(onPrimaryAction).toHaveBeenCalledWith(expect.objectContaining({
      action: { kind: "add-project", label: "Add Project…" },
      summary: expect.objectContaining({
        sessionKey: untrusted.sessionKey,
        project: { id: null, label: "External Codex" },
        lifecycle: "read-only",
      }),
    }));
  });

  it("does not render an enabled lifecycle action without a handler", async () => {
    const user = userEvent.setup();
    renderSurface({ sessions: [managedSession(0)], onPrimaryAction: undefined });

    await user.click(screen.getByRole("option", { name: /Atlas navigator/ }));

    expect(screen.queryByRole("button", { name: "Open session" })).not.toBeInTheDocument();
  });

  it("uses the session worktree in the reader and keeps recovery actions outside scrollback", async () => {
    const user = userEvent.setup();
    renderSurface({
      onDiscardSavedSession: vi.fn(),
      sessions: [managedSession(0, {
        title: "Oracle memory schema v2",
        workTree: { root: "/tmp/example", branch: "wt/oracle" },
        runtimeStatus: "restored",
        initialBuffer: "asleep output",
        createdAt: Date.now() - 9 * 24 * 60 * 60_000,
      })],
    });

    await user.click(screen.getByRole("option", { name: /Oracle memory schema v2/ }));
    const article = await screen.findByRole("article", { name: "Oracle memory schema v2" });
    expect(within(article).getByRole("heading", { level: 2 })).toHaveTextContent("Oracle memory schema v2");
    expect(within(article).getByText("Alfred")).toBeVisible();
    expect(within(article).getByText("wt/oracle")).toBeVisible();
    expect(within(article).getByText("Asleep")).toBeVisible();

    expect(within(article).getByRole("button", { name: "Resume" })).toHaveClass("sessions-reader__primary");
    const actions = within(article).getByRole("toolbar", { name: "Asleep session actions" });
    expect(within(actions).getAllByRole("button").map((button) => button.textContent)).toEqual(["Discard"]);

    const scrollback = within(article).getByRole("region", { name: "Scrollback" });
    expect(scrollback).toHaveTextContent("asleep output");
    expect(within(article).getByRole("button", { name: "Run details" })).toBeVisible();
    expect(within(scrollback).queryByRole("button")).toBeNull();
  });

  it("opens a session that was selected from outside, such as the deck's Asleep line", async () => {
    renderSurface(
      {
        sessions: [
          managedSession(0),
          managedSession(1, { title: "Parked refactor", runtimeStatus: "restored", initialBuffer: "asleep output" }),
        ],
      },
      { ...createInitialSessionsViewState(), selectedSessionKey: "managed:managed-1" },
    );

    expect(await screen.findByRole("article", { name: "Parked refactor" })).toHaveTextContent("asleep output");
    expect(screen.getByRole("option", { name: /Parked refactor/ })).toHaveAttribute("aria-selected", "true");
  });

  describe("archive", () => {
    const asleep = (index: number, title: string) => managedSession(index, {
      title, runtimeStatus: "restored", initialBuffer: `${title} output`,
      resumeTarget: { agentKind: "codex", sessionId: `content-${index}`, source: "codex-session-index" },
    });
    const titles = () => within(screen.getByRole("listbox", { name: "Session results" })).queryAllByRole("option").map((row) => row.querySelector(".sessions-result__title")?.textContent);
    const tab = (name: RegExp) => screen.getByRole("button", { name });
    const setup = () => {
      renderSurface({
        sessions: [managedSession(0, { title: "Working now" }), asleep(1, "Old one"), asleep(2, "Old two"), asleep(3, "Old three")],
      });
      return { user: userEvent.setup() };
    };

    it("archives a range at once, takes it back with Undo, and moves it back from Archived", async () => {
      const { user } = setup();
      expect(screen.queryByRole("checkbox", { name: "Select Working now" })).toBeNull();
      await user.click(screen.getByRole("checkbox", { name: "Select Old one" }));
      await user.keyboard("{Shift>}");
      await user.click(screen.getByRole("option", { name: /Old three/ }));
      await user.keyboard("{/Shift}");
      expect(screen.getByRole("main", { name: "Selected sessions" })).toHaveTextContent("3 sessions selected");

      await user.click(screen.getByRole("button", { name: "Archive" }));
      expect(titles()).toEqual(["Working now"]);
      expect(tab(/^Archived/)).toHaveTextContent("3");
      await user.click(screen.getByRole("button", { name: /^Undo/ }));
      expect(titles()).toEqual(["Working now", "Old one", "Old two", "Old three"]);

      await user.click(screen.getByRole("button", { name: /^Select all/ }));
      await user.click(screen.getByRole("button", { name: "Archive" }));
      await user.click(tab(/^Archived/));
      expect(titles()).toEqual(["Old one", "Old two", "Old three"]);
      await user.click(screen.getByRole("checkbox", { name: "Select Old two" }));
      await user.click(screen.getByRole("button", { name: "Move back" }));
      expect(titles()).toEqual(["Old one", "Old three"]);
      expect(tab(/^Recent/)).toHaveTextContent("2");
    });

    it("discards after a second click and hides the conversation its program still keeps", async () => {
      const onDiscardSavedSession = vi.fn(async (id: string) => id !== "managed-2");
      const user = userEvent.setup();
      renderSurface({
        onDiscardSavedSession,
        sessions: [asleep(1, "Old one"), asleep(2, "Old two")],
        externalSessions: [externalSession(1, { title: "Old one", lineageKey: "external-codex:content-1" })],
      });
      await user.click(screen.getByRole("button", { name: /^Select all/ }));
      await user.click(screen.getByRole("button", { name: "Discard…" }));
      expect(onDiscardSavedSession).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Discard 2?" }));
      expect(onDiscardSavedSession.mock.calls).toEqual([["managed-1"], ["managed-2"]]);
      // Alfred could not discard the second one, so it stays.
      await waitFor(() => expect(titles()).toEqual(["Old two"]));
      expect(tab(/^Archived/)).toHaveTextContent("0");
      expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
    });

    it("clears a selection with Escape before leaving History, and Space selects from the keyboard", async () => {
      const onBackToWork = vi.fn();
      renderSurface({ onBackToWork, sessions: [asleep(1, "Old one")] });
      const user = userEvent.setup();
      act(() => screen.getByRole("listbox").focus());
      await user.keyboard(" ");
      expect(screen.getByRole("main", { name: "Selected sessions" })).toBeInTheDocument();
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("main", { name: "Selected sessions" })).toBeNull();
      expect(onBackToWork).not.toHaveBeenCalled();
    });
  });

  it("restores scroll offsets without making the transcript live", async () => {
    const state: SessionsViewState = {
      ...createInitialSessionsViewState(),
      selectedSessionKey: "managed:managed-0",
      navigatorScrollTop: 70,
      readerScrollTop: 90,
      readerPages: [transcriptPage("managed:managed-0", [
        { id: "terminal", kind: "terminal", text: "asleep output" },
      ])],
    };
    renderSurface({ sessions: [managedSession(0)] }, state);

    const surface = screen.getByRole("region", { name: "History" });
    expect(screen.getByRole("listbox", { name: "Session results" })).toHaveProperty("scrollTop", 70);
    expect(surface.querySelector(".sessions-reader__scroll")).toHaveProperty("scrollTop", 90);
    expect(screen.getByRole("article", { name: /Atlas/ })).not.toHaveAttribute("aria-live");
  });
});
