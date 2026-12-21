import { describe, expect, it } from "vitest";
import { sessionState } from "./session-status";
import {
  addAgentSession,
  addManualSession,
  addStagedSessions,
  appendSessionActivity,
  attachRuntimeSession,
  approveStaged,
  closeSession,
  createInitialSessions,
  hydratePersistedTerminalSessions,
  hydrateStagedPlanSessions,
  hydrateLiveTerminalSessions,
  markSessionExited,
  markSessionStartFailed,
  recordSessionOutputActivity,
  rejectStaged,
  relaunchRestoredSession,
  generatedTitleForDetectedAgent,
  isGeneratedSessionTitle,
  renameSession,
  restartSession,
  type SessionTile,
} from "./session-state";
import type { AlfredPlanSession } from "../shared/alfred-ipc";
import type { AlfredStagedPlanSnapshot } from "../shared/alfred-ipc";
import type { TerminalCreateResult, TerminalDataEvent, TerminalSessionSnapshot } from "../shared/terminal-ipc";
import { isDeepSeekLaunch } from "../shared/agent-command";

function restoreSessionWithResumeTarget(sessionId: string) {
  const restored = hydratePersistedTerminalSessions([
    {
      clientId: "alfred-codex",
      title: "Codex audit",
      cwd: "/repo",
      source: "alfred",
      agentKind: "codex",
      command: "codex",
      args: ["resume", "stale-session-id"],
      resumeTarget: { agentKind: "codex", sessionId, source: "codex-session-index" },
      shell: "codex",
      buffer: "asleep codex output\n",
    },
  ]);

  return relaunchRestoredSession(restored, "alfred-codex")[0]!;
}

function restoreSessionWithoutResumeTarget() {
  const restored = hydratePersistedTerminalSessions([
    {
      clientId: "alfred-codex",
      title: "Codex audit",
      cwd: "/repo",
      source: "alfred",
      agentKind: "codex",
      command: "codex",
      args: ["resume", "unknown-session-id"],
      shell: "codex",
      buffer: "asleep codex output\n",
    },
  ]);

  return relaunchRestoredSession(restored, "alfred-codex")[0]!;
}

describe("desktop session state", () => {
  it("starts with one first-class manual terminal session", () => {
    const sessions = createInitialSessions("/Users/sample/Desktop/Alfred");

    expect(sessions).toEqual([
      {
        id: "manual-1",
        source: "manual",
        stage: "live",
        runtimeStatus: "starting",
        title: "zsh",
        workspaceId: "A",
        cwd: "/Users/sample/Desktop/Alfred",
      },
    ]);
  });

  it("adds manual terminal sessions with stable titles", () => {
    const initial = createInitialSessions("/Users/sample/Desktop/Alfred");
    const next = addManualSession(initial, "/Users/sample/Desktop/Alfred");

    expect(next).toHaveLength(2);
    expect(next[1]).toEqual({
      id: "manual-2",
      source: "manual",
      stage: "live",
      runtimeStatus: "starting",
      title: "zsh 2",
      workspaceId: "A",
      cwd: "/Users/sample/Desktop/Alfred",
    });
  });

  it("does not reuse an existing session id after close", () => {
    const initial = createInitialSessions("/Users/sample/Desktop/Alfred");
    const twoSessions = addManualSession(initial, "/Users/sample/Desktop/Alfred");
    const closedFirst = closeSession(twoSessions, "manual-1");
    const next = addManualSession(closedFirst, "/Users/sample/Desktop/Alfred");

    expect(next.map((session) => session.id)).toEqual(["manual-2", "manual-3"]);
    expect(next.map((session) => session.title)).toEqual(["zsh 2", "zsh 3"]);
  });

  it("leaves the workers of a closed orchestrator as sessions of their own", () => {
    let sessions = addAgentSession([], "claude", "/repo");
    sessions = addAgentSession(sessions, "codex", "/repo", "A", "Run the typecheck", "claude-1");
    expect(sessions[1]).toMatchObject({ id: "codex-1", parentSessionId: "claude-1" });

    const closed = closeSession(sessions, "claude-1");

    expect(closed.map((session) => session.id)).toEqual(["codex-1"]);
    expect(closed[0]).not.toHaveProperty("parentSessionId");
  });

  it("names an agent session after its first prompt, but not after a command or a short answer", () => {
    expect(addAgentSession([], "claude", "/repo", "A", "Fix the login bug\nand add a test").at(-1)!.title).toBe("Fix the login bug");
    expect(addAgentSession([], "codex", "/repo", "A", "/review").at(-1)!.title).toBe("Codex");
    expect(addAgentSession([], "claude", "/repo", "A", "").at(-1)!.title).toBe("Claude");
    // The agent makes its own worktree; the flag goes before the prompt, which follows --.
    expect(addAgentSession([], "codex", "/repo", "A", "Fix it", undefined, [], true).at(-1)!.args).toEqual(["--worktree", "--", "Fix it"]);
    expect(addAgentSession([], "claude", "/repo", "A", "", undefined, [], true).at(-1)!.args).toEqual(["--worktree"]);
  });

  it("does not give a new session the id of one seen earlier in the run", () => {
    expect(addAgentSession([], "claude", "/repo", "A", "", undefined, ["claude-1"]).at(-1)!.id).toBe("claude-2");
    expect(addManualSession([], "/repo", "A", undefined, ["manual-1", "claude-3"]).at(-1)!.id).toBe("manual-2");
  });

  it("titles a session by its shell or agent and numbers only another one of the same title in its project", () => {
    let sessions = createInitialSessions("/repo");
    sessions = addManualSession(sessions, "/repo");
    sessions = addManualSession(sessions, "/other", "B");
    sessions = addAgentSession(sessions, "codex", "/repo");
    sessions = addAgentSession(sessions, "codex", "/repo");
    sessions = addAgentSession(sessions, "claude", "/other", "B");

    expect(sessions.map(({ title, workspaceId }) => `${workspaceId} ${title}`)).toEqual([
      "A zsh", "A zsh 2", "B zsh", "A Codex", "A Codex 2", "B Claude",
    ]);
  });

  it("numbers a title only against the project's sessions that still run, not its asleep ones", () => {
    const asleep: SessionTile = {
      id: "manual-68", title: "Claude 68", workspaceId: "A", cwd: "/repo", source: "manual", stage: "live", runtimeStatus: "restored",
    };
    const sessions = addAgentSession([asleep], "claude", "/repo");

    expect(sessions.at(-1)?.title).toBe("Claude");
  });

  it("gives a detected agent the next free agent title in its project instead of the shell's number", () => {
    const live = (id: string, title: string, workspaceId = "A"): SessionTile => ({
      id, title, workspaceId, cwd: "/repo", source: "manual", stage: "live", runtimeStatus: "live",
    });
    for (const title of ["zsh", "zsh 68", "Manual · zsh 3", "Claude · session 4"]) {
      expect(isGeneratedSessionTitle(title)).toBe(true);
      const shell = live("manual-9", title);
      expect(generatedTitleForDetectedAgent([shell], shell, "codex")).toBe("Codex");
    }
    const shell = live("manual-9", "zsh 2");
    const sessions = [live("codex-1", "Codex"), live("codex-2", "Codex", "B"), shell];
    expect(generatedTitleForDetectedAgent(sessions, shell, "codex")).toBe("Codex 2");
    // Output keeps arriving after the rename; the title it already has stays.
    const renamed = live("manual-9", "Codex 2");
    expect(generatedTitleForDetectedAgent([live("codex-1", "Codex"), renamed], renamed, "codex")).toBe("Codex 2");
    expect(isGeneratedSessionTitle("Release reviewer")).toBe(false);
    const named = live("manual-9", "Release reviewer");
    expect(generatedTitleForDetectedAgent([named], named, "codex")).toBe("Release reviewer");
  });

  it("names a shell after the program in its foreground and gives its own title back at the prompt", () => {
    const shell: SessionTile = {
      id: "manual-2", runtimeId: "pty-b", title: "zsh 2", workspaceId: "A", cwd: "/repo", source: "manual", stage: "live",
      runtimeStatus: "live", shellBusy: true,
    };
    const other: SessionTile = { ...shell, id: "manual-1", runtimeId: "pty-a", title: "zsh" };
    const event = (update: Partial<TerminalDataEvent>): TerminalDataEvent => ({ id: "pty-b", data: "", activities: [], ...update });

    const [, running] = recordSessionOutputActivity([other, shell], event({ foregroundCommand: "pnpm dev" }));
    expect(running).toMatchObject({ title: "pnpm dev", shellTitle: "zsh 2" });
    // Its output keeps the name, and a new shell does not take the number it is away from.
    const [, still] = recordSessionOutputActivity([other, running!], event({ data: "ready in 412 ms\n" }));
    expect(still).toMatchObject({ title: "pnpm dev", shellTitle: "zsh 2" });
    expect(addManualSession([other, still!], "/repo", "A").at(-1)?.title).toBe("zsh 3");

    const [, prompt] = recordSessionOutputActivity([other, still!], event({ data: "% ", shellBusy: false }));
    expect(prompt?.title).toBe("zsh 2");
    expect(prompt).not.toHaveProperty("shellTitle");

    // An agent takes the agent title, judged by the shell's own name; a name you gave stays through either.
    const [, agent] = recordSessionOutputActivity([other, running!], event({ data: "Codex\n", foregroundAgentKind: "codex" }));
    expect(agent?.title).toBe("Codex");
    expect(agent).not.toHaveProperty("shellTitle");
    const [, renamed] = renameSession([other, running!], "manual-2", "Dev server");
    expect(renamed).not.toHaveProperty("shellTitle");
    const [, agentNamed] = recordSessionOutputActivity([other, { ...shell, title: "pnpm dev", shellTitle: "zsh 2" }], event({ agentTitle: "Fix the retry loop" }));
    expect(agentNamed).toMatchObject({ title: "Fix the retry loop" });
    expect(agentNamed).not.toHaveProperty("shellTitle");
    const changedFiles = [{ path: "/repo/a.ts", additions: 2, deletions: 1 }];
    const [, changed] = recordSessionOutputActivity([other, agentNamed!], event({ changeStats: { additions: 2, deletions: 1 }, changedFiles }));
    expect(changed).toMatchObject({ changeStats: { additions: 2, deletions: 1 }, changedFiles });
    const [, unchanged] = recordSessionOutputActivity([other, changed!], event({}));
    expect(unchanged).toMatchObject({ changeStats: { additions: 2, deletions: 1 }, changedFiles });
    const workTree = { root: "/repo/.worktrees/fix", branch: "fix" };
    const [, moved] = recordSessionOutputActivity([other, changed!], event({ workTree }));
    expect(recordSessionOutputActivity([other, moved!], event({}))[1]?.workTree).toEqual(workTree);
    expect(recordSessionOutputActivity([other, moved!], event({ workTree: null }))[1]).not.toHaveProperty("workTree");
    const [, kept] = recordSessionOutputActivity([other, renamed!], event({ foregroundCommand: "vitest --watch" }));
    expect(kept?.title).toBe("Dev server");
    expect(recordSessionOutputActivity([other, kept!], event({ shellBusy: false }))[1]?.title).toBe("Dev server");
  });

  it("keeps the same sessions while output changes nothing but its time within a second", () => {
    const agent: SessionTile = {
      id: "claude-1", runtimeId: "pty-a", title: "Claude", workspaceId: "A", cwd: "/repo", source: "manual", stage: "live",
      runtimeStatus: "live", agentKind: "claude",
    };
    const other: SessionTile = { ...agent, id: "claude-2", runtimeId: "pty-b", title: "Claude 2" };
    const chunk = (at: number, update: Partial<TerminalDataEvent> = {}): TerminalDataEvent =>
      ({ id: "pty-a", data: "✻ Thinking…", activities: [], foregroundAgentKind: "claude", at, ...update });

    const first = recordSessionOutputActivity([agent, other], chunk(10_000));
    expect(first[0]?.lastOutputAt).toBe(10_000);
    expect(recordSessionOutputActivity(first, chunk(10_400))).toBe(first);
    expect(recordSessionOutputActivity(first, chunk(11_000))[0]?.lastOutputAt).toBe(11_000);

    // Output after a signal or an event must read as newer than it, however soon it comes.
    const signalled = recordSessionOutputActivity(first, chunk(10_100, { data: "", agentSignal: { state: "needs-you", source: "hook", at: 10_100 } }));
    expect(recordSessionOutputActivity(signalled, chunk(10_200))[0]?.lastOutputAt).toBe(10_200);
    const activity = { id: "a1", kind: "approval" as const, title: "Approval", detail: "Allow edit?", at: 10_150 };
    const asked = recordSessionOutputActivity(first, chunk(10_150, { data: "", activities: [activity] }));
    expect(recordSessionOutputActivity(asked, chunk(10_300))[0]?.lastOutputAt).toBe(10_300);
  });

  it("keeps the address a busy shell printed until it is back at the prompt, and only then", () => {
    const shell: SessionTile = {
      id: "manual-1", runtimeId: "pty-a", title: "zsh", workspaceId: "A", cwd: "/repo", source: "manual", stage: "live",
      runtimeStatus: "live",
    };
    const event = (update: Partial<TerminalDataEvent>): TerminalDataEvent => ({ id: "pty-a", data: "", activities: [], ...update });
    const [typed] = recordSessionOutputActivity([shell], event({ data: "curl http://localhost:4310/", shellBusy: false }));
    expect(typed).not.toHaveProperty("servingUrl");
    const [serving] = recordSessionOutputActivity([typed!], event({ data: "  ➜  Local:   http://localhost:4310/\n", shellBusy: true }));
    expect(serving?.servingUrl).toBe("http://localhost:4310/");
    const [later] = recordSessionOutputActivity([serving!], event({ data: "hmr update /src/app.tsx\n" }));
    expect(later?.servingUrl).toBe("http://localhost:4310/");
    const [stopped] = recordSessionOutputActivity([later!], event({ data: "% ", shellBusy: false }));
    expect(stopped).not.toHaveProperty("servingUrl");

    const [reloaded] = hydrateLiveTerminalSessions([{
      id: "pty-a", clientId: "manual-1", title: "zsh", cwd: "/repo", source: "manual", shell: "/bin/zsh", createdAt: 1,
      buffer: "% pnpm dev\nLocal: http://localhost:4310/\n", shellBusy: true, foregroundCommand: "pnpm dev",
    }]);
    expect(reloaded).toMatchObject({ title: "pnpm dev", shellTitle: "zsh", servingUrl: "http://localhost:4310/" });
  });

  it("renames a session with normalized display text", () => {
    const initial = createInitialSessions("/Users/sample/Desktop/Alfred");
    const renamed = renameSession(initial, "manual-1", "  Spec   reviewer  ");

    expect(renamed[0]?.title).toBe("Spec reviewer");
    expect(renamed[0]).not.toHaveProperty("namedByYou");
    expect(renameSession(initial, "manual-1", "Spec reviewer", true)[0]).toMatchObject({ title: "Spec reviewer", namedByYou: true });
    expect(hydrateLiveTerminalSessions([{
      id: "pty-a", clientId: "manual-1", title: "Spec reviewer", cwd: "/repo", source: "manual", shell: "/bin/zsh", buffer: "", namedByYou: true,
    }])[0]).toMatchObject({ namedByYou: true });
    expect(hydratePersistedTerminalSessions([{
      clientId: "manual-1", title: "Spec reviewer", source: "manual", cwd: "/repo", shell: "/bin/zsh", namedByYou: true,
    }])[0]).toMatchObject({ namedByYou: true });
  });

  it("sanitizes titles from live, restored, staged, and attached runtime ingress", () => {
    const unsafeTitle = "\u001b[31mReview\u001b[0m \u001b]0;spoof\u0007PR";

    expect(attachRuntimeSession([createInitialSessions("/repo")[0]!], "manual-1", {
      id: "pty-attached",
      title: unsafeTitle,
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
    } as TerminalCreateResult)[0]?.title).toBe("Review PR");
    expect(hydrateLiveTerminalSessions([{
      id: "pty-live",
      title: unsafeTitle,
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      buffer: "",
    }])[0]?.title).toBe("Review PR");
    expect(hydratePersistedTerminalSessions([{
      clientId: "restored-1",
      title: unsafeTitle,
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
    }])[0]?.title).toBe("Review PR");
    expect(hydrateStagedPlanSessions({
      workspaceId: "A",
      id: "plan-1",
      prompt: "prepare",
      sessions: [{ id: "staged-1", kind: "codex", title: unsafeTitle, command: "codex", args: [] }],
    }, "/repo")[0]?.title).toBe("Review PR");
  });

  it("falls back to safe nonblank titles when hydrated titles sanitize empty", () => {
    expect(hydrateLiveTerminalSessions([{
      id: "pty-live",
      title: "\u001b]0;spoof\u0007\u001b[2J\u0000",
      source: "manual",
      cwd: "/repo",
      shell: "/bin/zsh",
      buffer: "",
    }])[0]?.title).toBe("Terminal");

    expect(hydratePersistedTerminalSessions([{
      clientId: "restored-codex",
      title: "\u001b]0;spoof\u0007\u001b[2J\u0000",
      source: "alfred",
      agentKind: "codex",
      command: "codex",
      args: [],
      cwd: "/repo",
      shell: "codex",
    }])[0]?.title).toBe("Codex");

    expect(hydrateStagedPlanSessions({
      workspaceId: "A",
      id: "plan-empty-title",
      prompt: "prepare",
      sessions: [{
        id: "staged-claude",
        kind: "claude",
        title: "\u001b]0;spoof\u0007\u001b[2J\u0000",
        command: "claude",
        args: [],
      }],
    }, "/repo")[0]?.title).toBe("Claude");
  });

  it("adds first-class Codex and Claude sessions", () => {
    const initial = createInitialSessions("/repo");
    const withCodex = addAgentSession(initial, "codex", "/repo", "A");
    const withClaude = addAgentSession(withCodex, "claude", "/repo", "A");

    expect(withClaude.slice(1)).toEqual([
      {
        id: "codex-1",
        title: "Codex",
        workspaceId: "A",
        cwd: "/repo",
        source: "manual",
        stage: "live",
        runtimeStatus: "starting",
        agentKind: "codex",
        command: "codex",
        args: [],
      },
      {
        id: "claude-1",
        title: "Claude",
        workspaceId: "A",
        cwd: "/repo",
        source: "manual",
        stage: "live",
        runtimeStatus: "starting",
        agentKind: "claude",
        command: "claude",
        args: [],
      },
    ]);
  });

  it("starts a session as the worker of another when New worker names its parent", () => {
    const initial = createInitialSessions("/repo");
    const withCodex = addAgentSession(initial, "codex", "/repo", "A", "", "manual-1");
    const withShell = addManualSession(withCodex, "/repo", "A", "codex-1");

    expect(withShell[1]).toMatchObject({ id: "codex-1", parentSessionId: "manual-1" });
    expect(withShell[2]).toMatchObject({ id: "manual-2", parentSessionId: "codex-1" });
    expect(addAgentSession(initial, "claude", "/repo")[1]).not.toHaveProperty("parentSessionId");
    expect(addManualSession(initial, "/repo")[1]).not.toHaveProperty("parentSessionId");
  });

  it("keeps a worker's parent across live and restored hydration", () => {
    const live = hydrateLiveTerminalSessions([{
      id: "runtime-worker",
      clientId: "codex-2",
      title: "Codex 2",
      source: "manual",
      agentKind: "codex",
      cwd: "/repo",
      shell: "/bin/zsh",
      buffer: "",
      parentClientId: "claude-1",
    }]);
    const restored = hydratePersistedTerminalSessions([{
      clientId: "codex-2",
      title: "Codex",
      source: "manual",
      agentKind: "codex",
      cwd: "/repo",
      parentClientId: "claude-1",
    }]);

    expect(live[0]).toMatchObject({ id: "codex-2", parentSessionId: "claude-1" });
    expect(restored[0]).toMatchObject({ id: "codex-2", parentSessionId: "claude-1" });
    expect(hydratePersistedTerminalSessions([{ clientId: "zsh-1", title: "zsh", source: "manual" }])[0])
      .not.toHaveProperty("parentSessionId");
  });

  it("hydrates live terminal tiles from persisted runtime snapshots", () => {
    const snapshots: TerminalSessionSnapshot[] = [
      {
        id: "pty-a",
        clientId: "manual-1",
        title: "Manual · zsh 1",
        cwd: "/repo",
        createdAt: 100,
        source: "manual",
        shell: "/bin/zsh",
        buffer: "hello\n",
        lastOutputAt: 120,
      },
      {
        id: "pty-b",
        clientId: "alfred-1",
        title: "API dev",
        cwd: "/repo/apps/api",
        source: "alfred",
        agentKind: "dev-server",
        shell: "pnpm",
        command: "pnpm",
        args: ["dev"],
        buffer: "ready\n",
      },
    ];

    expect(hydrateLiveTerminalSessions(snapshots)).toEqual([
      {
        id: "manual-1",
        runtimeId: "pty-a",
        runtimeStatus: "live",
        title: "Manual · zsh 1",
        workspaceId: "A",
        cwd: "/repo",
        createdAt: 100,
        source: "manual",
        stage: "live",
        lastOutputAt: 120,
        initialBuffer: "hello\n",
      },
      {
        id: "alfred-1",
        runtimeId: "pty-b",
        runtimeStatus: "live",
        title: "API dev",
        workspaceId: "A",
        cwd: "/repo/apps/api",
        source: "alfred",
        stage: "live",
        agentKind: "dev-server",
        command: "pnpm",
        args: ["dev"],
        initialBuffer: "ready\n",
      },
    ]);
  });

  it("continues manual numbering after hydrated manual sessions", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);
    const next = addManualSession(hydrated, "/repo");

    expect(next.map((session) => session.id)).toEqual(["manual-4", "manual-5"]);
  });

  it("restarts an existing tile without carrying stale runtime state", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "old output\n",
        lastOutputAt: 100,
      },
    ]);
    const exited = markSessionExited(hydrated, "pty-a", 1, undefined, 500);
    expect(exited[0]).toMatchObject({ runtimeStatus: "error", endedAt: 500, exitCode: 1 });

    expect(restartSession(exited, "manual-4")[0]).toEqual({
      id: "manual-4",
      title: "Manual · zsh 4",
      workspaceId: "A",
      cwd: "/repo",
      source: "manual",
      stage: "live",
      runtimeStatus: "starting",
    });
  });

  it.each([
    ["claude", "6f1c2a4e-8b1d-4c3e-9f2a-0d5e7b8c9a10", ["--resume", "6f1c2a4e-8b1d-4c3e-9f2a-0d5e7b8c9a10"]],
    ["codex", "019a2b3c-4d5e-7f60-8a1b-2c3d4e5f6a7b", ["resume", "019a2b3c-4d5e-7f60-8a1b-2c3d4e5f6a7b"]],
  ] as const)("restarts an ended %s in the conversation it named, not with its first prompt again", (agent, conversation, args) => {
    const exited = markSessionExited(hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: `${agent}-1`,
        title: "Fix the login bug",
        cwd: "/repo",
        source: "manual",
        shell: agent,
        buffer: "",
        agentKind: agent,
        command: agent,
        args: ["--", "fix the login bug"],
        resumeTarget: { agentKind: agent, sessionId: conversation, source: "agent-hook" },
        foregroundAgentKind: agent,
        agentSignal: { state: "needs-you", source: "hook", at: 100 },
        promptSubmitted: true,
        shellBusy: true,
      },
    ]), "pty-a");

    const restarted = restartSession(exited, `${agent}-1`)[0]!;

    expect(restarted).toMatchObject({ command: agent, args, resumeMode: "exact", runtimeStatus: "starting" });
    for (const stale of ["agentSignal", "promptSubmitted", "detectedAgentKind", "shellBusy"]) {
      expect(restarted).not.toHaveProperty(stale);
    }
  });

  it("restarts an agent that never named its conversation as it was launched", () => {
    const exited = markSessionExited(hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "claude-1",
        title: "Fix the login bug",
        cwd: "/repo",
        source: "manual",
        shell: "claude",
        buffer: "",
        agentKind: "claude",
        command: "claude",
        args: ["--", "fix the login bug"],
      },
    ]), "pty-a");

    const restarted = restartSession(exited, "claude-1")[0]!;

    expect(restarted).toMatchObject({ command: "claude", args: ["--", "fix the login bug"], runtimeStatus: "starting" });
    expect(restarted).not.toHaveProperty("resumeMode");
  });

  it("hydrates restored transcript tiles without runtime ids", () => {
    const hydrated = hydratePersistedTerminalSessions([
      {
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "last output\n",
        createdAt: 250,
        lastActivityAt: 300,
        lastOutputAt: 320,
        activityEvents: [
          {
            id: "manual-4-activity-300-1",
            kind: "output",
            title: "Progress reported",
            detail: "last output ready",
            at: 300,
          },
        ],
      },
    ]);

    expect(hydrated).toEqual([
      {
        id: "manual-4",
        runtimeStatus: "restored",
        title: "Manual · zsh 4",
        workspaceId: "A",
        cwd: "/repo",
        createdAt: 250,
        source: "manual",
        stage: "live",
        lastActivityAt: 300,
        lastOutputAt: 320,
        activityEvents: [
          {
            id: "manual-4-activity-300-1",
            kind: "output",
            title: "Progress reported",
            detail: "last output ready",
            at: 300,
          },
        ],
        initialBuffer: "last output\n",
      },
    ]);
  });

  it("relaunches a restored transcript in the same tile", () => {
    const restored = hydratePersistedTerminalSessions([
      {
        clientId: "manual-2",
        title: "Manual · zsh 2",
        cwd: "/repo",
        source: "manual",
        command: "pnpm",
        args: ["test"],
        shell: "pnpm",
        buffer: "asleep output\n",
        createdAt: 300,
        lastOutputAt: 320,
      },
    ]);

    expect(relaunchRestoredSession(restored, "manual-2")[0]).toEqual({
      id: "manual-2",
      title: "Manual · zsh 2",
      workspaceId: "A",
      cwd: "/repo",
      source: "manual",
      stage: "live",
      runtimeStatus: "starting",
      createdAt: 300,
      lastOutputAt: 320,
      command: "pnpm",
      args: ["test"],
      initialBuffer: "asleep output\n",
    });
  });

  it("resumes restored Codex and Claude agent conversations instead of replaying the original prompt", () => {
    const restored = hydratePersistedTerminalSessions([
      {
        clientId: "alfred-codex",
        title: "Codex audit",
        cwd: "/repo",
        source: "alfred",
        agentKind: "codex",
        command: "codex",
        args: ["do the original audit"],
        shell: "codex",
        buffer: "asleep codex output\n",
      },
      {
        clientId: "alfred-claude",
        title: "Claude UI review",
        cwd: "/repo",
        source: "alfred",
        agentKind: "claude",
        command: "claude",
        args: ["do the original UI review"],
        shell: "claude",
        buffer: "asleep claude output\n",
      },
    ]);

    expect(relaunchRestoredSession(restored, "alfred-codex")[0]).toMatchObject({
      id: "alfred-codex",
      runtimeStatus: "starting",
      command: "codex",
      args: ["resume", "--last"],
      initialBuffer: "asleep codex output\n",
    });
    expect(relaunchRestoredSession(restored, "alfred-claude")[1]).toMatchObject({
      id: "alfred-claude",
      runtimeStatus: "starting",
      command: "claude",
      args: ["--continue"],
      initialBuffer: "asleep claude output\n",
    });
  });

  it("keeps a specific Codex resume target when relaunching a restored external session", () => {
    const codexSessionId = "019edc4b-0000-7000-9000-specific";
    const restored = hydratePersistedTerminalSessions([
      {
        clientId: "external-codex",
        title: "Codex · Load Alfred memory",
        cwd: "/Users/sample/Desktop/Alfred",
        source: "manual",
        agentKind: "codex",
        command: "codex",
        args: ["resume", codexSessionId],
        resumeTarget: { agentKind: "codex", sessionId: codexSessionId, source: "external-session-index" },
        shell: "codex",
        buffer: "asleep external output\n",
      },
    ]);

    expect(relaunchRestoredSession(restored, "external-codex")[0]).toMatchObject({
      id: "external-codex",
      runtimeStatus: "starting",
      command: "codex",
      args: ["resume", codexSessionId],
      resumeTarget: { agentKind: "codex", sessionId: codexSessionId, source: "external-session-index" },
      initialBuffer: "asleep external output\n",
    });
  });

  it("resumes the Claude conversation its hooks named, and the latest one without it", () => {
    const conversation = "6f1c2a4e-8b1d-4c3e-9f2a-0d5e7b8c9a10";
    const restored = hydratePersistedTerminalSessions([
      {
        clientId: "claude-named",
        title: "Claude",
        cwd: "/repo",
        source: "alfred",
        agentKind: "claude",
        command: "claude",
        // Claude returns to the worktree it made by itself; a second --worktree would make another.
        args: ["--worktree", "--", "Fix the login bug"],
        workTree: { root: "/repo/.claude/worktrees/login", branch: "worktree-login" },
        resumeTarget: { agentKind: "claude", sessionId: conversation, source: "agent-hook" },
        shell: "claude",
        buffer: "asleep\n",
      },
      { clientId: "claude-unnamed", title: "Claude", cwd: "/repo", source: "alfred", agentKind: "claude", command: "claude", args: [], shell: "claude", buffer: "asleep\n" },
    ]);

    expect(relaunchRestoredSession(restored, "claude-named")[0]).toMatchObject({
      command: "claude",
      args: ["--resume", conversation],
      resumeMode: "exact",
    });
    expect(relaunchRestoredSession(restored, "claude-unnamed")[1]).toMatchObject({
      command: "claude",
      args: ["--continue"],
      resumeMode: "latest",
    });
  });

  it("resumes a worker on the model and effort it was launched with, so a DeepSeek one stays on DeepSeek", () => {
    const restored = hydratePersistedTerminalSessions([
      {
        clientId: "claude-2",
        title: "Worker",
        cwd: "/repo",
        source: "manual",
        agentKind: "claude",
        command: "claude",
        args: ["--model", "deepseek-flash[1m]", "--effort", "high", "--", "Run the tests"],
        resumeTarget: { agentKind: "claude", sessionId: "conv-1", source: "agent-hook" },
        shell: "claude",
        buffer: "",
      },
      {
        clientId: "codex-2",
        title: "Codex worker",
        cwd: "/repo",
        source: "manual",
        agentKind: "codex",
        command: "codex",
        args: ["-m", "gpt-6.1-sol", "-c", "model_reasoning_effort=\"xhigh\"", "--", "-m is part of the prompt"],
        shell: "codex",
        buffer: "",
      },
    ]);

    const claude = relaunchRestoredSession(restored, "claude-2")[0]!;
    expect(claude.args).toEqual(["--model", "deepseek-flash[1m]", "--effort", "high", "--resume", "conv-1"]);
    expect(isDeepSeekLaunch(claude.command, claude.args)).toBe(true);
    expect(relaunchRestoredSession([claude], "claude-2")[0]!.args).toEqual(claude.args);
    expect(relaunchRestoredSession(restored, "codex-2")[1]!.args)
      .toEqual(["resume", "-m", "gpt-6.1-sol", "-c", "model_reasoning_effort=\"xhigh\"", "--last"]);
  });

  it("resumes Gemini's own conversation, or the latest one when Alfred never learned its id", () => {
    const gemini = { title: "Gemini", cwd: "/repo", source: "manual" as const, agentKind: "gemini" as const, command: "agy", args: ["-i", "Fix it"], shell: "agy", buffer: "" };
    const restored = hydratePersistedTerminalSessions([
      { ...gemini, clientId: "gemini-1", resumeTarget: { agentKind: "gemini", sessionId: "affd4071-9160-4a90-9ab2-daf87e2fbe01", source: "agent-hook" } },
      { ...gemini, clientId: "gemini-2" },
    ]);

    expect(relaunchRestoredSession(restored, "gemini-1")[0])
      .toMatchObject({ command: "agy", args: ["--conversation=affd4071-9160-4a90-9ab2-daf87e2fbe01"], resumeMode: "exact" });
    expect(relaunchRestoredSession(restored, "gemini-2")[1]).toMatchObject({ command: "agy", args: ["--continue"], resumeMode: "latest" });
  });

  it("resumes Codex in the worktree it made, not in the project folder", () => {
    const codex = (clientId: string, cwd: string, root: string) => ({
      clientId, title: "Codex", cwd, source: "manual" as const, agentKind: "codex" as const, command: "codex",
      args: ["--worktree", "--", "Fix it"], workTree: { root }, shell: "codex", buffer: "",
    });
    const restored = hydratePersistedTerminalSessions([
      codex("codex-1", "/repo", "/home/.codex/worktrees/ab12/repo"),
      // A session started in a subfolder of its repository stays there.
      codex("codex-2", "/repo/apps/web", "/repo"),
    ]);

    expect(relaunchRestoredSession(restored, "codex-1")[0]!.args).toEqual(["resume", "-C", "/home/.codex/worktrees/ab12/repo", "--last"]);
    expect(relaunchRestoredSession(restored, "codex-2")[1]!.args).toEqual(["resume", "--last"]);
  });

  it("resumes exact Codex target when resumeTarget is present", () => {
    const restored = restoreSessionWithResumeTarget("codex-session-123");
    expect(restored.command).toBe("codex");
    expect(restored.args).toEqual(["resume", "codex-session-123"]);
  });

  it("marks Codex resume as latest fallback when resumeTarget is missing", () => {
    const restored = restoreSessionWithoutResumeTarget();
    expect(restored.command).toBe("codex");
    expect(restored.args).toEqual(["resume", "--last"]);
    expect(restored.resumeMode).toBe("latest");
  });

  it("uses persisted resumeTarget when relaunching a restored managed Codex session", () => {
    const codexSessionId = "019edc4b-0000-7000-9000-managed";
    const restored = hydratePersistedTerminalSessions([
      {
        clientId: "alfred-codex",
        title: "Codex audit",
        cwd: "/repo",
        source: "alfred",
        agentKind: "codex",
        command: "codex",
        args: ["do the original audit"],
        resumeTarget: { agentKind: "codex", sessionId: codexSessionId, source: "codex-session-index" },
        shell: "codex",
        buffer: "asleep codex output\n",
      },
    ]);

    expect(restored[0]).toMatchObject({
      resumeTarget: { agentKind: "codex", sessionId: codexSessionId, source: "codex-session-index" },
    });
    expect(relaunchRestoredSession(restored, "alfred-codex")[0]).toMatchObject({
      id: "alfred-codex",
      runtimeStatus: "starting",
      command: "codex",
      args: ["resume", codexSessionId],
      resumeTarget: { agentKind: "codex", sessionId: codexSessionId, source: "codex-session-index" },
    });
  });

  it("returns a failed restored relaunch to recovery instead of losing the transcript", () => {
    const restored = hydratePersistedTerminalSessions([
      {
        clientId: "codex-2",
        title: "Codex · session 2",
        cwd: "/repo",
        source: "manual",
        agentKind: "codex",
        command: "codex",
        args: [],
        shell: "codex",
        buffer: "asleep output\n",
      },
    ]);

    const relaunching = relaunchRestoredSession(restored, "codex-2");
    const failed = markSessionStartFailed(relaunching, "codex-2");

    expect(failed[0]).toMatchObject({
      runtimeStatus: "restored",
      initialBuffer: "asleep output\n",
    });
  });

  it("tracks runtime lifecycle transitions for live sessions", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);

    expect(markSessionExited(hydrated, "pty-a")[0]?.runtimeStatus).toBe("exited");
    expect(markSessionExited(hydrated, "pty-a", 2)[0]?.runtimeStatus).toBe("error");
    expect(markSessionStartFailed(hydrated, "manual-4")[0]?.runtimeStatus).toBe("error");
  });

  it("copies resolved runtime metadata back into the session tile", () => {
    const initial = [{
      ...createInitialSessions("", "A")[0]!,
      initialBuffer: "old transcript\n",
      lastOutputAt: 100,
      launchPreflight: { status: "ready", label: "Ready", detail: "Will launch in the selected project." } as const,
    }];
    const next = attachRuntimeSession(initial, "manual-1", {
      id: "runtime-1",
      clientId: "manual-1",
      title: "Manual · zsh 1",
      source: "manual",
      workspaceId: "A",
      cwd: "/Users/sample/Desktop/Alfred",
      createdAt: 500,
      shell: "/bin/zsh",
    });

    expect(next[0]).toMatchObject({
      runtimeId: "runtime-1",
      runtimeStatus: "live",
      cwd: "/Users/sample/Desktop/Alfred",
      createdAt: 500,
    });
    expect(next[0]?.initialBuffer).toBeUndefined();
    expect(next[0]?.launchPreflight).toBeUndefined();
    expect(next[0]?.lastOutputAt).toBeUndefined();
  });

  it("appends bounded first-class activity events to a session", () => {
    const initial = createInitialSessions("/repo");
    const next = appendSessionActivity(
      initial,
      "manual-1",
      { kind: "lifecycle", title: "Session attached", detail: "zsh is running." },
      100,
    );

    expect(next[0]).toMatchObject({
      lastActivityAt: 100,
      activityEvents: [
        {
          id: "manual-1-activity-100-1",
          kind: "lifecycle",
          title: "Session attached",
          detail: "zsh is running.",
          at: 100,
        },
      ],
    });
  });

  it("records notable output lines as session activity", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);

    const next = recordSessionOutputActivity(
      hydrated,
      {
        id: "pty-a",
        data: "\u001b[31mError: build failed\u001b[0m\n",
        activities: [
          {
            id: "manual-4-activity-200-1",
            kind: "error",
            title: "Error reported",
            detail: "Error: build failed",
            payload: { type: "error", message: "Error: build failed" },
            at: 200,
          },
        ],
      },
      200,
    );

    expect(next[0]?.lastOutputAt).toBe(200);
    expect(next[0]?.activityEvents?.[0]).toMatchObject({
      kind: "error",
      title: "Error reported",
      detail: "Error: build failed",
      at: 200,
    });
  });

  it("uses main output timestamps when delayed renderer delivery precedes an approval", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);
    const plain = recordSessionOutputActivity(
      hydrated,
      { id: "pty-a", data: "fixture\n", activities: [], at: 1000 },
      1050,
    );
    const approved = recordSessionOutputActivity(
      plain,
      {
        id: "pty-a",
        data: "Approval required: apply patch?",
        at: 1010,
        activities: [{
          id: "approval-1010",
          kind: "approval",
          title: "Waiting for approval",
          detail: "Approval required: apply patch?",
          at: 1010,
        }],
      },
      1060,
    );

    expect(approved[0]?.lastOutputAt).toBe(1010);
    expect(sessionState(approved[0]!, "ready", 1100)).toEqual({
      kind: "needs-you", label: "needs you", reason: "approval",
    });
  });

  it("uses renderer now for output without at, without inventing timeline events", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);

    const next = recordSessionOutputActivity(
      hydrated,
      { id: "pty-a", data: "plain shell prompt\n", activities: [] },
      240,
    );

    expect(next[0]).toMatchObject({ lastOutputAt: 240 });
    expect(next[0]?.activityEvents).toBeUndefined();
  });

  it("applies agent signals and shell state without treating them as output", () => {
    const tile = {
      id: "manual-4",
      runtimeId: "pty-a",
      title: "Manual · zsh 4",
      workspaceId: "A",
      cwd: "/repo",
      source: "manual" as const,
      stage: "live" as const,
      runtimeStatus: "live" as const,
      lastOutputAt: 100,
    };
    const signal = { state: "needs-you" as const, source: "hook" as const, at: 200, detail: "Bash: ls" };

    const signalled = recordSessionOutputActivity(
      [tile],
      { id: "pty-a", data: "", activities: [], agentSignal: signal, shellBusy: true },
      300,
    );
    expect(signalled[0]).toMatchObject({ agentSignal: signal, shellBusy: true, lastOutputAt: 100 });

    const unchanged = recordSessionOutputActivity([signalled[0]!], { id: "pty-a", data: "out", activities: [] }, 400);
    expect(unchanged[0]).toMatchObject({ agentSignal: signal, shellBusy: true, lastOutputAt: 400 });

    const cleared = recordSessionOutputActivity([unchanged[0]!], { id: "pty-a", data: "", activities: [], agentSignal: null }, 500);
    expect(cleared[0]?.agentSignal).toBeUndefined();
    expect(cleared[0]?.shellBusy).toBe(true);
  });

  it.each([
    ["codex", "Codex"],
    ["claude", "Claude"],
  ] as const)("renames a generated manual title for detected %s", (kind, expectedTitle) => {
    const next = recordSessionOutputActivity(
      [{
        id: "manual-4",
        runtimeId: "pty-a",
        title: "Manual · zsh 4",
        workspaceId: "A",
        cwd: "/repo",
        source: "manual",
        stage: "live",
        runtimeStatus: "live",
      }],
      { id: "pty-a", clientId: "manual-4", data: "", foregroundAgentKind: kind, activities: [] },
    );

    expect(next[0]?.title).toBe(expectedTitle);
  });

  it("does not overwrite a custom title when an agent is detected", () => {
    const next = recordSessionOutputActivity(
      [{
        id: "manual-4",
        runtimeId: "pty-a",
        title: "Release reviewer",
        workspaceId: "A",
        cwd: "/repo",
        source: "manual",
        stage: "live",
        runtimeStatus: "live",
      }],
      { id: "pty-a", clientId: "manual-4", data: "", foregroundAgentKind: "codex", activities: [] },
    );

    expect(next[0]?.title).toBe("Release reviewer");
  });

  it("records supplied approval events as waiting activity", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);

    const event: TerminalDataEvent = {
      id: "pty-a",
      data: "text that is not parsed in renderer",
      activities: [{
        id: "manual-4-activity-260-1",
        kind: "approval",
        title: "Waiting for approval",
        detail: "Approval required: apply patch?",
        payload: { type: "approval", prompt: "Approval required: apply patch?" },
        at: 260,
      }],
    };
    const next = recordSessionOutputActivity(hydrated, event, 260);

    expect(next[0]?.activityEvents?.[0]).toMatchObject({
      kind: "approval",
      title: "Waiting for approval",
      detail: "Approval required: apply patch?",
    });
  });

  it("preserves producer event identity and ignores repeated delivery by id", () => {
    const hydrated: SessionTile[] = [{
      id: "manual-4",
      title: "Manual · zsh 4",
      workspaceId: "A",
      cwd: "/repo",
      source: "manual",
      stage: "live",
      runtimeStatus: "starting",
    }];
    const producerEvent = {
      id: "manual-4-activity-1234-1",
      kind: "approval" as const,
      title: "Waiting for approval",
      detail: "Approval required: apply patch?",
      payload: { type: "approval" as const, prompt: "Approval required: apply patch?" },
      at: 1_234,
    };
    const terminalEvent: TerminalDataEvent = {
      id: "pty-before-create",
      clientId: "manual-4",
      data: "Approval required: apply patch?",
      activities: [producerEvent],
    };

    const once = recordSessionOutputActivity(hydrated, terminalEvent, 2_000);
    const repeated = recordSessionOutputActivity(once, terminalEvent, 3_000);

    expect(repeated[0]?.activityEvents).toEqual([producerEvent]);
    expect(repeated[0]?.activityEvents?.[0]).toBe(producerEvent);
    expect(repeated[0]?.lastActivityAt).toBe(producerEvent.at);
    expect(repeated[0]?.lastOutputAt).toBe(3_000);
  });

  it("rejects client-id data and exit events from an older runtime generation", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-current",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);
    const staleData: TerminalDataEvent = {
      id: "pty-stale",
      clientId: "manual-4",
      data: "Approval required: stale generation",
      activities: [{
        id: "stale-activity",
        kind: "approval",
        title: "Stale approval",
        detail: "Must not attach",
        at: 500,
      }],
    };

    expect(recordSessionOutputActivity(hydrated, staleData, 500)).toBe(hydrated);
    expect(markSessionExited(hydrated, "pty-stale", 1, "manual-4")).toEqual(hydrated);
  });

  it("correlates exit by client id only until the runtime id resolves", () => {
    const unresolved: SessionTile[] = [{
      id: "manual-4",
      title: "Manual · zsh 4",
      workspaceId: "A",
      cwd: "/repo",
      source: "manual",
      stage: "live",
      runtimeStatus: "starting",
    }];

    expect(markSessionExited(unresolved, "pty-new", 1, "manual-4")).toEqual([
      expect.objectContaining({ id: "manual-4", runtimeId: "pty-new", runtimeStatus: "error" }),
    ]);
  });

  it("keeps the latest visible activity last after notable output", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "codex-1",
        title: "Codex · session 1",
        cwd: "/repo",
        source: "manual",
        agentKind: "codex",
        shell: "codex",
        buffer: "",
      },
    ]);

    const next = recordSessionOutputActivity(
      hydrated,
      {
        id: "pty-a",
        data: 'Bash("pnpm test")\nDo you want to proceed? y/N\n',
        activities: [
          {
            id: "codex-1-activity-300-1",
            kind: "command",
            title: "Ran command",
            detail: '"pnpm test"',
            payload: { type: "command", command: "pnpm test" },
            at: 300,
          },
          {
            id: "codex-1-activity-300-2",
            kind: "approval",
            title: "Waiting for approval",
            detail: "Do you want to proceed? y/N",
            payload: { type: "approval", prompt: "Do you want to proceed? y/N" },
            at: 300,
          },
        ],
      },
      300,
    );

    expect(next[0]?.activityEvents?.at(-1)).toMatchObject({
      kind: "approval",
      title: "Waiting for approval",
      detail: "Do you want to proceed? y/N",
    });
  });

  it("records multiple structured activity events from one terminal chunk", () => {
    const hydrated = hydrateLiveTerminalSessions([
      {
        id: "pty-a",
        clientId: "manual-4",
        title: "Manual · zsh 4",
        cwd: "/repo",
        source: "manual",
        shell: "/bin/zsh",
        buffer: "",
      },
    ]);

    const next = recordSessionOutputActivity(
      hydrated,
      {
        id: "pty-a",
        data: 'Bash("pnpm test")\nEdit(apps/desktop/src/renderer/app.tsx)\n',
        activities: [
          {
            id: "manual-4-activity-280-1",
            kind: "command",
            title: "Ran command",
            detail: '"pnpm test"',
            payload: { type: "command", command: "pnpm test" },
            at: 280,
          },
          {
            id: "manual-4-activity-280-2",
            kind: "file",
            title: "Edit file",
            detail: "apps/desktop/src/renderer/app.tsx",
            payload: {
              type: "file",
              operation: "edited",
              path: "apps/desktop/src/renderer/app.tsx",
            },
            at: 280,
          },
        ],
      },
      280,
    );

    expect(next[0]?.activityEvents).toEqual([
      expect.objectContaining({ kind: "command", title: "Ran command" }),
      expect.objectContaining({ kind: "file", title: "Edit file" }),
    ]);
  });

  it("assigns new manual sessions to the selected project", () => {
    const next = addManualSession(createInitialSessions("/repo", "A"), "/repo", "UI");

    expect(next[1]).toMatchObject({ id: "manual-2", workspaceId: "UI" });
  });
});

describe("staged sessions", () => {
  const planSessions: AlfredPlanSession[] = [
    { kind: "dev-server", title: "API dev", command: "pnpm", args: ["--filter", "@alfred/api", "dev"] },
    { kind: "shell", title: "DB logs", command: "tail", args: ["-f", "logs/db.log"], cwd: "/var/log" },
    { kind: "codex", title: "Refactor pass", command: "codex", args: [], safetyNote: "rm -rf detected" },
    {
      kind: "claude",
      title: "Blocked review",
      command: "claude",
      args: [],
      launchPreflight: {
        status: "blocked",
        code: "cwd_missing",
        label: "Folder missing",
        reason: "apps/review is not a folder in this project.",
      },
    },
  ];

  it("addStagedSessions appends one tile per plan session with stable Alfred-prefixed ids", () => {
    const initial = createInitialSessions("/repo");
    const next = addStagedSessions(initial, planSessions, "/repo");

    expect(next).toHaveLength(5); // 1 manual + 4 staged
    const staged = next.slice(1);
    expect(staged[0]).toEqual({
      id: "alfred-1",
      title: "API dev",
      workspaceId: "A",
      cwd: "/repo",
      source: "alfred",
      stage: "staged",
      command: "pnpm",
      args: ["--filter", "@alfred/api", "dev"],
      agentKind: "dev-server",
    });
    expect(staged[1]).toMatchObject({ id: "alfred-2", cwd: "/var/log", agentKind: "shell" });
    expect(staged[2]).toMatchObject({
      id: "alfred-3",
      agentKind: "codex",
      safetyNote: "rm -rf detected",
    });
    expect(staged[3]).toMatchObject({
      id: "alfred-4",
      agentKind: "claude",
      launchPreflight: expect.objectContaining({ status: "blocked" }),
    });
  });

  it("addStagedSessions sanitizes runtime plan titles and falls back when they sanitize empty", () => {
    const initial = createInitialSessions("/repo");
    const next = addStagedSessions(initial, [
      {
        kind: "codex",
        title: "\u001b[31mReview\u001b[0m \u001b]0;spoof\u0007PR",
        command: "codex",
        args: [],
      },
      {
        kind: "claude",
        title: "\u001b]0;spoof\u0007\u001b[2J\u0000",
        command: "claude",
        args: [],
      },
    ], "/repo");

    expect(next.slice(1).map((session) => session.title)).toEqual(["Review PR", "Claude"]);
    expect(next.slice(1).map((session) => session.id)).toEqual(["alfred-1", "alfred-2"]);
  });

  it("hydrates staged tiles from a persisted Alfred plan snapshot", () => {
    const snapshot: AlfredStagedPlanSnapshot = {
      workspaceId: "A",
      id: "plan-1",
      prompt: "prepare",
      sessions: [
        { id: "alfred-9", kind: "shell", title: "Logs", command: "tail", args: ["-f", "app.log"] },
        {
          id: "alfred-10",
          kind: "codex",
          title: "Review",
          command: "codex",
          args: [],
          cwd: "/repo",
          safetyNote: "review command",
          launchPreflight: { status: "ready", label: "Ready", detail: "Will launch in the selected project." },
        },
      ],
    };

    expect(hydrateStagedPlanSessions(snapshot, "/fallback")).toEqual([
      {
        id: "alfred-9",
        title: "Logs",
        workspaceId: "A",
        cwd: "/fallback",
        source: "alfred",
        stage: "staged",
        command: "tail",
        args: ["-f", "app.log"],
        agentKind: "shell",
      },
      {
        id: "alfred-10",
        title: "Review",
        workspaceId: "A",
        cwd: "/repo",
        source: "alfred",
        stage: "staged",
        command: "codex",
        args: [],
        agentKind: "codex",
        safetyNote: "review command",
        launchPreflight: { status: "ready", label: "Ready", detail: "Will launch in the selected project." },
      },
    ]);
  });

  it("addStagedSessions assigns ids that do not collide across multiple plans", () => {
    const initial = createInitialSessions("/repo");
    const firstPlan = addStagedSessions(initial, planSessions.slice(0, 2), "/repo");
    const secondPlan = addStagedSessions(firstPlan, planSessions.slice(0, 1), "/repo");

    const ids = secondPlan.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length); // all unique
    expect(ids).toEqual(["manual-1", "alfred-1", "alfred-2", "alfred-3"]);
  });

  it("addStagedSessions falls back to defaultCwd when plan session omits cwd", () => {
    const initial = createInitialSessions("/repo");
    const planWithoutCwd: AlfredPlanSession[] = [
      { kind: "shell", title: "no cwd", command: "ls", args: [] },
    ];
    const next = addStagedSessions(initial, planWithoutCwd, "/some/default");
    expect(next[1]?.cwd).toBe("/some/default");
  });

  it("addStagedSessions assigns staged tiles to the active workspace", () => {
    const next = addStagedSessions(createInitialSessions("/repo", "A"), planSessions.slice(0, 1), "/repo", "UI");

    expect(next[1]).toMatchObject({ id: "alfred-1", workspaceId: "UI" });
  });

  it("approveStaged flips stage from 'staged' to 'live' on the matching id only", () => {
    const initial = createInitialSessions("/repo");
    const withStaged = addStagedSessions(initial, planSessions, "/repo");
    const after = approveStaged(withStaged, "alfred-2");

    expect(after.find((s) => s.id === "alfred-2")?.stage).toBe("live");
    expect(after.find((s) => s.id === "alfred-1")?.stage).toBe("staged");
    expect(after.find((s) => s.id === "alfred-3")?.stage).toBe("staged");
    expect(after.find((s) => s.id === "alfred-4")?.stage).toBe("staged");
  });

  it("approveStaged is a no-op for unknown ids and for already-live tiles", () => {
    const initial = createInitialSessions("/repo");
    const before = addStagedSessions(initial, planSessions, "/repo");
    expect(approveStaged(before, "no-such-id")).toEqual(before);
    expect(approveStaged(before, "manual-1")).toEqual(before); // already live
  });

  it("rejectStaged removes the matching staged tile only", () => {
    const initial = createInitialSessions("/repo");
    const before = addStagedSessions(initial, planSessions, "/repo");
    const after = rejectStaged(before, "alfred-2");

    expect(after.map((s) => s.id)).toEqual(["manual-1", "alfred-1", "alfred-3", "alfred-4"]);
  });

  it("rejectStaged refuses to remove live tiles", () => {
    const initial = createInitialSessions("/repo");
    const before = addStagedSessions(initial, planSessions, "/repo");
    const after = rejectStaged(before, "manual-1");
    expect(after).toEqual(before); // manual is live, not staged → unchanged
  });

  it("keeps staged tiles queued while an edit is being rechecked", () => {
    const initial = createInitialSessions("/repo");
    const before = addStagedSessions(initial, planSessions, "/repo").map((session) =>
      session.id === "alfred-1" ? { ...session, stagedReviewStatus: "checking" as const } : session,
    );

    expect(approveStaged(before, "alfred-1")).toEqual(before);
  });

  it("refuses to approve preflight-blocked staged tiles", () => {
    const initial = createInitialSessions("/repo");
    const before = addStagedSessions(initial, planSessions, "/repo");

    expect(approveStaged(before, "alfred-4")).toEqual(before);
  });

  it("drops one-shot launch preflight after a staged launch fails", () => {
    const initial = createInitialSessions("/repo");
    const before = addStagedSessions(
      initial,
      [
        {
          kind: "codex",
          title: "Codex task",
          command: "codex",
          args: [],
          launchPreflight: { status: "ready", label: "Ready", detail: "Will launch in the selected project." },
        },
      ],
      "/repo",
    );
    const launching = approveStaged(before, "alfred-1");
    const failed = markSessionStartFailed(launching, "alfred-1");

    expect(failed[1]).toMatchObject({
      id: "alfred-1",
      stage: "staged",
      runtimeStatus: "error",
    });
    expect(failed[1]?.launchPreflight).toBeUndefined();
  });
});
