import { mkdir, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createExternalSessionsReader } from "./external-sessions.js";
import { SUMMARY_CACHE_COUNT_LIMIT, SUMMARY_CACHE_TEXT_LIMIT } from "../shared/sessions-ipc.js";
import {
  writeCodexSummaryFixtures,
  writeLargeCodexTranscriptFixture,
} from "../test-support/codex-session-fixtures.js";

// Resource tests intentionally create thousands of files or a 10 MiB transcript;
// the default 5s timeout is too tight when the full suite contends for disk I/O.
const RESOURCE_TEST_TIMEOUT_MS = 60_000;

// A folder for one test, removed when it ends; the resource tests fill theirs with up to 20 MB.
function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

describe("Codex sessions reader", () => {
  it("maps sessions from an agent's own worktrees inside the project back to it", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const projectRoot = path.join(codexHome, "project");
    const checkouts = [path.join(projectRoot, ".worktrees", "feature-a"), path.join(projectRoot, ".claude", "worktrees", "feature-b")];
    const sessionDir = path.join(codexHome, "sessions", "2026", "08", "07");
    await Promise.all([...checkouts, sessionDir].map((folder) => mkdir(folder, { recursive: true })));
    await Promise.all(checkouts.map((cwd, index) => writeFile(
      path.join(sessionDir, `checkout-${index}.jsonl`),
      codexLines({ id: `checkout-session-${index}`, cwd, title: `Checkout session ${index}` }),
    )));

    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Alfred", rootPath: projectRoot }],
    });

    expect(listed.sessions).toHaveLength(2);
    for (const session of listed.sessions) {
      expect(session).toMatchObject({ project: { id: "A", label: "Alfred" }, lifecycle: "resumable" });
    }
    await expect(reader.resolveExternalSession({ sessionKey: listed.sessions.find((session) => session.title === "Checkout session 0")!.sessionKey })).resolves.toEqual({
      kind: "resume",
      projectId: "A",
      cwd: checkouts[0],
      sessionId: "checkout-session-0",
      agentKind: "codex",
    });
  });

  it("assigns a nested project by its longest matching root", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const parentRoot = path.join(codexHome, "very-long-parent-project-name");
    const childRoot = path.join(parentRoot, "x");
    const sessionDir = path.join(codexHome, "sessions", "2026", "09", "08");
    await mkdir(childRoot, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "nested.jsonl"),
      codexLines({ id: "nested-session", cwd: childRoot, title: "Nested project session" }),
    );

    const listed = await createExternalSessionsReader({ codexHome }).listExternalSessions({
      projects: [
        { id: "PARENT", label: "Parent", rootPath: parentRoot },
        { id: "CHILD", label: "Child", rootPath: childRoot },
      ],
    });

    expect(listed.sessions[0]).toMatchObject({ project: { id: "CHILD", label: "Child" } });
  });

  it("returns display-safe opaque summaries in cursor pages and resolves selected keys", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const workspaceA = "/workspaces/alfred";
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    const sessionId = "019fff00-1111-7222-8333-444444444444";
    await mkdir(sessionDir, { recursive: true });

    await Promise.all(
      Array.from({ length: 81 }, async (_, index) => {
        const id = index === 0 ? sessionId : `session-${String(index).padStart(3, "0")}`;
        const file = path.join(sessionDir, `rollout-${id}.jsonl`);
        await writeFile(file, codexLines({ id, cwd: workspaceA, title: `Session ${index}` }));
        const when = index === 0
          ? new Date("2026-07-20T12:00:00.000Z")
          : new Date(`2026-07-20T10:${String(index % 60).padStart(2, "0")}:00.000Z`);
        await utimes(file, when, when);
      }),
    );

    const reader = createExternalSessionsReader({ codexHome });
    const result = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Alfred", rootPath: workspaceA }],
    });

    expect(result.sessions[0]).not.toHaveProperty("transcriptPath");
    expect(JSON.stringify(result)).not.toContain(codexHome);
    expect(result.sessions).toHaveLength(80);
    expect(result.sessions[0]?.sessionKey).not.toContain(sessionId);
    expect(result.sessions[0]?.contentSessionKey).toEqual(`external-codex:${sessionId}`);
    expect(result.nextCursor).toEqual(expect.any(String));
    expect(await reader.resolveExternalSession(result.sessions[0]!.sessionKey)).toEqual({
      kind: "resume",
      projectId: "A",
      cwd: workspaceA,
      sessionId,
      agentKind: "codex",
    });
  });

  it("classifies dot-segment and symlink escapes outside a project as read-only", async () => {
    const temporaryRoot = temporaryDirectory("alfred-session-trust-");
    const workspaceRoot = path.join(temporaryRoot, "workspace");
    const outsideRoot = path.join(temporaryRoot, "outside");
    const symlinkEscape = path.join(workspaceRoot, "linked-outside");
    const codexHome = path.join(temporaryRoot, "codex-home");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(outsideRoot, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await symlink(outsideRoot, symlinkEscape, "dir");
    await writeFile(
      path.join(sessionDir, "dot-escape.jsonl"),
      codexLines({ id: "dot-escape", cwd: `${workspaceRoot}/../outside`, title: "Dot escape" }),
    );
    await writeFile(
      path.join(sessionDir, "symlink-escape.jsonl"),
      codexLines({ id: "symlink-escape", cwd: symlinkEscape, title: "Symlink escape" }),
    );

    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Workspace", rootPath: workspaceRoot }],
    });

    expect(listed.sessions).toHaveLength(2);
    expect(listed.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ title: "Dot escape", lifecycle: "read-only", project: { id: null, label: "External Codex" } }),
      expect.objectContaining({ title: "Symlink escape", lifecycle: "read-only", project: { id: null, label: "External Codex" } }),
    ]));
  });

  it("discovers summaries once for a multi-page cursor snapshot and rediscovers on refresh", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    await writeCodexSummaryFixtures(codexHome, 120, "/fixture/project");
    const onSummaryDiscovery = vi.fn();
    const reader = createExternalSessionsReader({
      codexHome,
      onSummaryDiscovery,
    });
    const request = {
      projects: [{ id: "A", label: "Fixture project", rootPath: "/fixture/project" }],
      limit: 80,
    };

    const first = await reader.listExternalSessions(request);
    const second = await reader.listExternalSessions({ ...request, cursor: first.nextCursor! });

    expect(first.sessions).toHaveLength(80);
    expect(second.sessions).toHaveLength(40);
    expect(onSummaryDiscovery).toHaveBeenCalledTimes(1);

    await reader.listExternalSessions(request);
    expect(onSummaryDiscovery).toHaveBeenCalledTimes(2);
    await expect(reader.listExternalSessions({ ...request, cursor: first.nextCursor! }))
      .rejects.toThrow("Invalid external sessions cursor.");
  });

  it("releases an unfinished list snapshot without clearing aliases for published rows", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    await writeCodexSummaryFixtures(codexHome, 120, "/fixture/project");
    const reader = createExternalSessionsReader({ codexHome });
    const request = {
      projects: [{ id: "A", label: "Fixture project", rootPath: "/fixture/project" }],
      limit: 80,
    };
    const first = await reader.listExternalSessions(request);
    reader.releaseListSnapshot({ cursor: first.nextCursor! });

    await expect(reader.listExternalSessions({ ...request, cursor: first.nextCursor! }))
      .rejects.toThrow("Invalid external sessions cursor.");
    await expect(reader.resolveExternalSession(first.sessions[0]!.sessionKey)).resolves.toMatchObject({
      kind: "resume",
      projectId: "A",
    });
  });

  it("reads a listed external transcript through its content session key without making that key resumable", async () => {
    const { codexHome } = await transcriptFixture("content-alias", [
      { type: "session_meta", payload: { id: "content-alias", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Alias question" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Alias answer" }] } },
    ]);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Repo", rootPath: "/repo" }],
    });
    const summary = listed.sessions[0]!;

    const page = await reader.readTranscriptPage({ sessionKey: summary.contentSessionKey });

    expect(page.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual([
      "Alias question",
      "Alias answer",
    ]);
    expect(await reader.resolveExternalSession(summary.contentSessionKey)).toEqual({ kind: "none" });
    expect(await reader.resolveExternalSession(summary.sessionKey)).toEqual({
      kind: "resume",
      projectId: "A",
      cwd: "/repo",
      sessionId: "content-alias",
      agentKind: "codex",
    });
  });

  it("rejects unknown content-shaped transcript keys without exposing local paths", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const reader = createExternalSessionsReader({ codexHome });
    const error = await reader.readTranscriptPage({ sessionKey: "external-codex:not-listed" }).catch((reason: unknown) => reason);

    assert(error instanceof Error);
    expect(error).toMatchObject({ message: "Unknown external session." });
    expect(`${error.message}:${JSON.stringify(error)}`).not.toContain(codexHome);
  });

  it("keeps the newest duplicate and prioritizes the Codex title index", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const olderDir = path.join(codexHome, "sessions", "2026", "07", "19");
    const newerDir = path.join(codexHome, "sessions", "2026", "07", "20");
    const sessionId = "019fff11-1111-7222-8333-444444444444";
    await mkdir(olderDir, { recursive: true });
    await mkdir(newerDir, { recursive: true });
    await writeFile(path.join(codexHome, "session_index.jsonl"), JSON.stringify({ id: sessionId, thread_name: "Indexed title" }));
    const olderFile = path.join(olderDir, `rollout-old-${sessionId}.jsonl`);
    const newerFile = path.join(newerDir, `rollout-new-${sessionId}.jsonl`);
    await writeFile(olderFile, codexLines({ id: sessionId, cwd: "/workspaces/alfred", title: "Older title" }));
    await writeFile(newerFile, codexLines({ id: sessionId, cwd: "/workspaces/alfred", title: "Newest title" }));
    await utimes(olderFile, new Date("2026-07-19T10:00:00.000Z"), new Date("2026-07-19T10:00:00.000Z"));
    await utimes(newerFile, new Date("2026-07-20T10:00:00.000Z"), new Date("2026-07-20T10:00:00.000Z"));

    const result = await createExternalSessionsReader({ codexHome }).listExternalSessions({
      projects: [{ id: "A", label: "Alfred", rootPath: "/workspaces/alfred" }],
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ title: "Indexed title", updatedAt: Date.parse("2026-07-20T10:00:00.000Z") });
  });

  it("preserves the Codex thread name exactly instead of sanitizing or truncating it", async () => {
    const exactTitle = `Plan  redesignu  Alfreda — ${"szczegółowy kierunek ".repeat(6).trim()}`;
    const { codexHome } = await transcriptFixture("exact-index-title", [
      { type: "session_meta", payload: { id: "exact-index-title", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fallback title" }] } },
    ]);
    await writeFile(path.join(codexHome, "session_index.jsonl"), JSON.stringify({
      id: "exact-index-title",
      thread_name: exactTitle,
    }));

    const listed = await createExternalSessionsReader({ codexHome }).listExternalSessions({ projects: [] });

    expect(listed.sessions[0]?.title).toBe(exactTitle);
  });

  it("preserves delegated Codex lineage as an opaque parent content key", async () => {
    const { codexHome } = await transcriptFixture("delegated-child", [
      {
        type: "session_meta",
        payload: {
          id: "delegated-child",
          parent_thread_id: "parent-conversation",
          cwd: "/repo",
          originator: "codex subagent",
        },
      },
      {
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Inspect one bounded concern" }] },
      },
    ]);

    const listed = await createExternalSessionsReader({ codexHome }).listExternalSessions({
      projects: [{ id: "A", label: "Repo", rootPath: "/repo" }],
    });

    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0]).toMatchObject({
      lineageKey: "external-codex:parent-conversation",
      contentSessionKey: "external-codex:delegated-child",
      parentContentSessionKey: "external-codex:parent-conversation",
    });
  });

  it("rejects invalid cursors and clamps the requested page limit", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(sessionDir, { recursive: true });
    await Promise.all(Array.from({ length: 101 }, async (_, index) => {
      await writeFile(path.join(sessionDir, `rollout-${index}.jsonl`), codexLines({ id: `session-${index}`, cwd: "/workspaces/alfred", title: `Session ${index}` }));
    }));
    const reader = createExternalSessionsReader({ codexHome });

    await expect(reader.listExternalSessions({ projects: [], cursor: "not-a-cursor" })).rejects.toThrow("Invalid external sessions cursor.");
    await expect(reader.listExternalSessions({ projects: [], limit: 101 })).resolves.toMatchObject({ sessions: expect.any(Array) });
    expect((await reader.listExternalSessions({ projects: [], limit: 101 })).sessions).toHaveLength(100);
  });

  it("keeps oversized metadata pages within the 512 KiB response ceiling", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      path.join(sessionDir, "oversized.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: "oversized-session",
            cwd: "/workspaces/alfred",
            model: "m".repeat(600 * 1024),
            originator: "o".repeat(600 * 1024),
          },
        }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Large metadata" }] } }),
      ].join("\n"),
    );

    const result = await createExternalSessionsReader({ codexHome }).listExternalSessions({
      projects: [{ id: "A", label: "p".repeat(600 * 1024), rootPath: "/workspaces/alfred" }],
    });

    expect(result.sessions).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
    expect(result.sessions[0]?.contentSessionKey).toBe("external-codex:oversized-session");
  });

  it("skips an oversized session id without hiding the next valid session", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    const oversizedFile = path.join(sessionDir, "oversized-id.jsonl");
    const validFile = path.join(sessionDir, "valid-id.jsonl");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(oversizedFile, codexLines({
      id: "x".repeat(600 * 1024),
      cwd: "/workspaces/alfred",
      title: "Oversized id",
    }));
    await writeFile(validFile, codexLines({
      id: "valid-session",
      cwd: "/workspaces/alfred",
      title: "Valid session",
    }));
    await utimes(oversizedFile, new Date("2026-07-20T12:00:00.000Z"), new Date("2026-07-20T12:00:00.000Z"));
    await utimes(validFile, new Date("2026-07-20T11:00:00.000Z"), new Date("2026-07-20T11:00:00.000Z"));

    const reader = createExternalSessionsReader({ codexHome });
    const result = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Alfred", rootPath: "/workspaces/alfred" }],
      limit: 1,
    });

    expect(result.sessions).toEqual([
      expect.objectContaining({ title: "Valid session", contentSessionKey: "external-codex:valid-session" }),
    ]);
    expect(result.total).toBe(1);
    expect(result.nextCursor).toBeNull();
    await expect(reader.resolveExternalSession(result.sessions[0]!.sessionKey)).resolves.toMatchObject({
      kind: "resume",
      sessionId: "valid-session",
      agentKind: "codex",
    });
  });

  it("skips an oversized session cwd without hiding the next valid session", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    const oversizedFile = path.join(sessionDir, "oversized-cwd.jsonl");
    const validFile = path.join(sessionDir, "valid-cwd.jsonl");
    await mkdir(sessionDir, { recursive: true });
    await writeFile(oversizedFile, codexLines({
      id: "oversized-cwd",
      cwd: `/${"界".repeat(200 * 1024)}`,
      title: "Oversized cwd",
    }));
    await writeFile(validFile, codexLines({
      id: "valid-cwd",
      cwd: "/workspaces/alfred",
      title: "Valid cwd",
    }));
    await utimes(oversizedFile, new Date("2026-07-20T12:00:00.000Z"), new Date("2026-07-20T12:00:00.000Z"));
    await utimes(validFile, new Date("2026-07-20T11:00:00.000Z"), new Date("2026-07-20T11:00:00.000Z"));

    const reader = createExternalSessionsReader({ codexHome });
    const result = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Alfred", rootPath: "/workspaces/alfred" }],
      limit: 1,
    });

    expect(result.sessions).toEqual([
      expect.objectContaining({ title: "Valid cwd", contentSessionKey: "external-codex:valid-cwd" }),
    ]);
    expect(result.total).toBe(1);
    expect(result.nextCursor).toBeNull();
    await expect(reader.resolveExternalSession(result.sessions[0]!.sessionKey)).resolves.toMatchObject({
      kind: "resume",
      cwd: "/workspaces/alfred",
    });
  });

  it("advances the cursor when the byte ceiling shortens a metadata page", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    const largeMetadata = "ࠀ".repeat(512);
    await mkdir(sessionDir, { recursive: true });
    await Promise.all(Array.from({ length: 100 }, (_, index) => writeFile(
      path.join(sessionDir, `metadata-${index}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: { id: `metadata-${index}`, cwd: "/workspaces/alfred", model: largeMetadata, originator: largeMetadata },
      }),
    )));
    const reader = createExternalSessionsReader({ codexHome });
    const request = { projects: [{ id: "A", label: largeMetadata, rootPath: "/workspaces/alfred" }], limit: 100 };

    const first = await reader.listExternalSessions(request);
    const second = await reader.listExternalSessions({ ...request, cursor: first.nextCursor! });

    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(512 * 1024);
    expect(first.sessions).not.toHaveLength(100);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(second.sessions).not.toHaveLength(0);
    expect(second.sessions.some((session) => first.sessions.some((firstSession) => firstSession.sessionKey === session.sessionKey))).toBe(false);
  });

  it("rejects an oversized project id before it can stall a byte-limited cursor", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const reader = createExternalSessionsReader({ codexHome });

    await expect(reader.listExternalSessions({
      projects: [{ id: "x".repeat(512 * 1024), label: "Alfred", rootPath: "/workspaces/alfred" }],
    })).rejects.toThrow("Invalid external sessions project id.");
  });

  it("projects a clean conversation by default and keeps known source roles in raw mode", async () => {
    const { codexHome, file } = await transcriptFixture("roles", [
      { type: "session_meta", payload: { id: "roles", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Question" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Answer" }] } },
      { type: "response_item", payload: { type: "message", role: "system", content: [{ type: "output_text", text: "Instruction" }] } },
      { type: "response_item", payload: { type: "message", role: "tool", content: [{ type: "output_text", text: "Do not show" }] } },
      { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{}" } },
      "{ not json",
    ]);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });

    const page = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey });
    const rawPage = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey, mode: "raw" });

    expect(page.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual(["Question", "Answer"]);
    expect(rawPage.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual(["Question", "Answer", "Instruction"]);
    expect(page.blocks.every((block) => block.kind !== "message" || ["user", "assistant", "system"].includes(block.role))).toBe(true);
    expect(page.blocks.some((block) => block.kind === "notice")).toBe(true);
    expect(page.partial).toBe(true);
    expect(file).toContain("roles.jsonl");
  });

  it("shows only the six latest clean conversation messages, and says so, but reads them all to copy", async () => {
    const records = [
      { type: "session_meta", payload: { id: "latest-messages", cwd: "/repo" } },
      ...Array.from({ length: 12 }, (_, index) => ({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `message-${index}` }] },
      })),
    ];
    const { codexHome } = await transcriptFixture("latest-messages", records);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });

    const conversation = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey });

    expect(conversation.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual([
      "message-6",
      "message-7",
      "message-8",
      "message-9",
      "message-10",
      "message-11",
    ]);
    expect(conversation).toMatchObject({ nextCursor: null, earlier: true });

    const { sessionKey } = listed.sessions[0]!;
    const whole = await reader.readTranscript({ sessionKey });
    expect(whole.map((block) => block.text)).toEqual(Array.from({ length: 12 }, (_, index) => `message-${index}`));
    await expect(reader.readTranscript({ sessionKey: "external-codex:unknown" })).rejects.toThrow("Unknown external session.");
  });

  it("finds the latest messages across reverse-read chunks without corrupting UTF-8", async () => {
    const records = [
      { type: "session_meta", payload: { id: "latest-unicode", cwd: "/repo" } },
      ...Array.from({ length: 8 }, (_, index) => ({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: `message-${index}:${"ż".repeat(6_000)}` }],
        },
      })),
    ];
    const { codexHome } = await transcriptFixture("latest-unicode", records);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });

    const conversation = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey });

    expect(conversation.blocks).toHaveLength(6);
    expect(conversation.blocks.map((block) => block.text.slice(0, 10))).toEqual([
      "message-2:",
      "message-3:",
      "message-4:",
      "message-5:",
      "message-6:",
      "message-7:",
    ]);
    expect(conversation.blocks.every((block) => !block.text.includes("�"))).toBe(true);
  });

  it("keeps the Codex index title while removing injected runtime envelopes from snippets and the default reader", async () => {
    const injected = `<recommended_plugins>\n- Gmail\n- Slack\n</recommended_plugins>\n\n<in-app-browser-context source="ambient-ui-state">\nCurrent URL: http://localhost\n</in-app-browser-context>\n\n## My request for Codex:\nBuild the compact project conversation library`;
    const { codexHome } = await transcriptFixture("clean-presentation", [
      { type: "session_meta", payload: { id: "clean-presentation", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: injected }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Implemented the library." }] } },
    ]);
    await writeFile(path.join(codexHome, "session_index.jsonl"), JSON.stringify({
      id: "clean-presentation",
      thread_name: "Build the compact project conversation library — Codex title",
    }));
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });

    expect(listed.sessions[0]).toMatchObject({
      title: "Build the compact project conversation library — Codex title",
      snippet: "Build the compact project conversation library",
    });

    const conversation = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey });
    const raw = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey, mode: "raw" });
    expect(conversation.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual([
      "Build the compact project conversation library",
      "Implemented the library.",
    ]);
    expect(JSON.stringify(conversation)).not.toContain("recommended_plugins");
    expect(JSON.stringify(raw)).toContain("recommended_plugins");
  });

  it("bounds transcript pages by 50 blocks and 256 KiB and rejects opaque or stale cursors", async () => {
    const records: Array<Record<string, unknown>> = [{ type: "session_meta", payload: { id: "bounded", cwd: "/repo" } }];
    for (let index = 0; index < 60; index += 1) {
      records.push({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `message-${index}` }] } });
    }
    const { codexHome, file } = await transcriptFixture("bounded", records);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
    const first = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey, mode: "raw" });

    expect(first.blocks).toHaveLength(50);
    expect(first.blocks.reduce((sum, block) => sum + Buffer.byteLength(block.text), 0)).toBeLessThanOrEqual(256 * 1024);
    expect(first.nextCursor).toEqual(expect.any(String));
    await expect(reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey, cursor: "opaque-path", mode: "raw" })).rejects.toThrow("Transcript cursor is invalid or stale.");
    await writeFile(file, `${await readText(file)}\n${JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "changed" }] } })}`);
    await expect(reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey, cursor: first.nextCursor!, mode: "raw" })).rejects.toThrow("Transcript cursor is invalid or stale.");

    const huge = await transcriptFixture("large-block", [
      { type: "session_meta", payload: { id: "large-block", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(300 * 1024) }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "After oversized record" }] } },
    ]);
    const hugeReader = createExternalSessionsReader({ codexHome: huge.codexHome });
    const hugeListed = await hugeReader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
    const hugePage = await hugeReader.readTranscriptPage({ sessionKey: hugeListed.sessions[0]!.sessionKey, mode: "raw" });
    expect(Buffer.byteLength(hugePage.blocks[0]!.text)).toBeLessThan(256 * 1024);
    expect(hugePage.nextCursor).toEqual(expect.any(String));
    expect(hugePage.partial).toBe(true);
    expect(hugePage.blocks.some((block) => block.kind === "notice" && block.text === "Some transcript content was truncated to fit this page.")).toBe(true);
    const afterHuge = await hugeReader.readTranscriptPage({ sessionKey: hugeListed.sessions[0]!.sessionKey, cursor: hugePage.nextCursor!, mode: "raw" });
    expect(afterHuge.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual(["After oversized record"]);
  });

  it("keeps a near-limit valid message intact and reports a following malformed record on the next page", async () => {
    const intact = "n".repeat(256 * 1024 - 8);
    const { codexHome } = await transcriptFixture("notice-boundary", [
      { type: "session_meta", payload: { id: "notice-boundary", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: intact }] } },
      "{ malformed",
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "After malformed" }] } },
    ]);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
    const first = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey, mode: "raw" });
    const second = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey, cursor: first.nextCursor!, mode: "raw" });

    expect(first.partial).toBe(false);
    expect(first.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual([intact]);
    expect(Buffer.byteLength(first.blocks[0]!.text)).toBe(Buffer.byteLength(intact));
    expect(second.partial).toBe(true);
    expect(second.blocks.some((block) => block.kind === "notice" && block.text === "Some malformed transcript records were omitted.")).toBe(true);
    expect(second.blocks.filter((block) => block.kind === "message").map((block) => block.text)).toEqual(["After malformed"]);
  });

  it("reserves a pending malformed notice before admitting a near-limit valid message", async () => {
    const nearLimit = "r".repeat(256 * 1024 - 8);
    const { codexHome } = await transcriptFixture("notice-reserve", [
      { type: "session_meta", payload: { id: "notice-reserve", cwd: "/repo" } },
      "{ malformed",
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: nearLimit }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Later valid" }] } },
    ]);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
    const sessionKey = listed.sessions[0]!.sessionKey;
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await reader.readTranscriptPage({ sessionKey, ...(cursor ? { cursor } : {}), mode: "raw" });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    expect(pages.flatMap((page) => page.blocks.filter((block) => block.kind === "notice").map((block) => block.text))).toEqual(["Some malformed transcript records were omitted."]);
    expect(pages.flatMap((page) => page.blocks.filter((block) => block.kind === "message").map((block) => block.text))).toEqual([nearLimit, "Later valid"]);
    expect(Buffer.byteLength(pages.flatMap((page) => page.blocks).find((block) => block.kind === "message")!.text)).toBe(Buffer.byteLength(nearLimit));
  });

  it("uses UTF-8 byte cursors and returns every source message exactly once across byte-limited pages", async () => {
    const messages = Array.from({ length: 120 }, (_, index) => `${String(index).padStart(3, "0")}:${"x".repeat(6_000)}`);
    const records = [
      { type: "session_meta", payload: { id: "byte-pages", cwd: "/repo" } },
      ...messages.map((text) => ({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } })),
    ];
    const { codexHome } = await transcriptFixture("byte-pages", records);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
    const sessionKey = listed.sessions[0]!.sessionKey;
    const first = await reader.readTranscriptPage({ sessionKey, mode: "raw" });
    const firstCursor = decodeCursor(first.nextCursor!);
    const expectedFirstOffset = Buffer.byteLength(records.slice(0, 44).map((record) => JSON.stringify(record)).join("\n") + "\n");
    const received = first.blocks.filter((block) => block.kind === "message").map((block) => block.text);
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await reader.readTranscriptPage({ sessionKey, cursor, mode: "raw" });
      received.push(...page.blocks.filter((block) => block.kind === "message").map((block) => block.text));
      cursor = page.nextCursor;
    }

    expect(firstCursor.offset).toBe(expectedFirstOffset);
    expect(firstCursor.offset).toBeGreaterThan(120);
    expect(received).toEqual(messages);
  });

  it("refreshes an unchanged transcript when the Codex title index changes", async () => {
    const { codexHome } = await transcriptFixture("indexed", [
      { type: "session_meta", payload: { id: "indexed", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fallback" }] } },
    ]);
    const index = path.join(codexHome, "session_index.jsonl");
    await writeFile(index, JSON.stringify({ id: "indexed", thread_name: "First indexed title" }));
    const reader = createExternalSessionsReader({ codexHome });
    expect((await reader.listExternalSessions({ projects: [] })).sessions[0]?.title).toBe("First indexed title");

    await writeFile(index, JSON.stringify({ id: "indexed", thread_name: "Updated indexed title" }));
    expect((await reader.listExternalSessions({ projects: [] })).sessions[0]?.title).toBe("Updated indexed title");

    await writeFile(index, JSON.stringify({
      id: "indexed",
      thread_name: "<recommended_plugins>Hidden runtime envelope</recommended_plugins>",
    }));
    expect((await reader.listExternalSessions({ projects: [] })).sessions[0]?.title).toBe("<recommended_plugins>Hidden runtime envelope</recommended_plugins>");

    await writeFile(index, "");
    expect((await reader.listExternalSessions({ projects: [] })).sessions[0]?.title).toBe("Fallback");
  });

  it("accounts for private source data when evicting summary cache entries", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(sessionDir, { recursive: true });
    const privateCwd = `/repo/${"x".repeat(3 * 1024 * 1024)}`;
    for (let index = 0; index < 4; index += 1) {
      await writeFile(path.join(sessionDir, `private-${index}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: `private-${index}`, cwd: privateCwd } }));
    }

    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [] });

    expect(listed.total).toBeLessThan(4);
    expect(reader.getDiagnostics().summaryCount).toBeLessThan(4);
    expect(reader.getDiagnostics().summaryBytes).toBeLessThanOrEqual(10 * 1024 * 1024);
  });

  it("returns a path-free transcript error when a listed source disappears", async () => {
    const { codexHome, file } = await transcriptFixture("gone", [
      { type: "session_meta", payload: { id: "gone", cwd: "/repo" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Gone" }] } },
    ]);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
    await unlink(file);
    const error = await reader.readTranscriptPage({ sessionKey: listed.sessions[0]!.sessionKey }).catch((reason: unknown) => reason);

    assert(error instanceof Error);
    expect(error).toMatchObject({ message: "Unable to read external session transcript." });
    expect(`${error.message}:${JSON.stringify(error)}`).not.toContain(file);
    expect(`${error.message}:${JSON.stringify(error)}`).not.toContain(codexHome);
  });

  it("evicts transcript pages by session LRU and respects decoded byte diagnostics", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(sessionDir, { recursive: true });
    for (let index = 0; index < 4; index += 1) {
      await writeFile(path.join(sessionDir, `session-${index}.jsonl`), codexLines({ id: `session-${index}`, cwd: "/repo", title: "x".repeat(64 * 1024) }));
    }
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
    for (const session of listed.sessions) await reader.readTranscriptPage({ sessionKey: session.sessionKey });

    expect(reader.getDiagnostics()).toMatchObject({ cachedSessionCount: 3 });
    expect(reader.getDiagnostics().decodedTranscriptBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  });

  it("bounds summary cache diagnostics beyond the configured entry limit", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(sessionDir, { recursive: true });
    await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(
      path.join(sessionDir, `summary-${index}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: `summary-${index}` } }),
    )));
    expect(SUMMARY_CACHE_COUNT_LIMIT).toBe(5_000);
    vi.resetModules();
    vi.doMock("../shared/sessions-ipc.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../shared/sessions-ipc.js")>(),
      SUMMARY_CACHE_COUNT_LIMIT: 3,
    }));
    try {
      const { createExternalSessionsReader: createReaderWithSmallCache } = await import("./external-sessions.js");
      const reader = createReaderWithSmallCache({ codexHome });
      await reader.listExternalSessions({ projects: [], limit: 1 });

      expect(reader.getDiagnostics().summaryCount).toBe(3);
      expect(reader.getDiagnostics().summaryBytes).toBeLessThanOrEqual(10 * 1024 * 1024);
    } finally {
      vi.doUnmock("../shared/sessions-ipc.js");
      vi.resetModules();
    }
  });

  it("indexes 5,000 deterministic summaries while keeping summary diagnostics capped", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    await writeCodexSummaryFixtures(codexHome, 5_000, "/fixture/project");
    const reader = createExternalSessionsReader({ codexHome });

    const listed = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Fixture project", rootPath: "/fixture/project" }],
      limit: 1,
    });
    const diagnostics = reader.getDiagnostics();

    expect(listed.total).toBe(5_000);
    expect(listed.sessions).toHaveLength(1);
    expect(diagnostics.summaryCount).toBe(SUMMARY_CACHE_COUNT_LIMIT);
    expect(diagnostics.summaryBytes).toBeLessThanOrEqual(10 * 1024 * 1024);
    console.info(JSON.stringify({
      evidence: "sessions-summary-resource",
      listedTotal: listed.total,
      summaryBytes: diagnostics.summaryBytes,
      summaryCount: diagnostics.summaryCount,
    }));
  }, RESOURCE_TEST_TIMEOUT_MS);

  it("bounds and releases a renderer-consumed snapshot when discovery exceeds the 5,000 summary cap", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    await writeCodexSummaryFixtures(codexHome, SUMMARY_CACHE_COUNT_LIMIT + 1, "/fixture/project");
    const onSummaryDiscovery = vi.fn();
    const reader = createExternalSessionsReader({ codexHome, onSummaryDiscovery });
    const request = {
      projects: [{ id: "A", label: "Fixture project", rootPath: "/fixture/project" }],
      limit: 80,
    };
    let cursor: string | undefined;
    let finalPageCursor: string | undefined;
    let listedCount = 0;
    let pageCount = 0;
    const startedAt = performance.now();
    do {
      finalPageCursor = cursor;
      const page = await reader.listExternalSessions({
        ...request,
        ...(cursor ? { cursor } : {}),
        limit: 80,
      });
      expect(page.total).toBe(SUMMARY_CACHE_COUNT_LIMIT);
      listedCount += page.sessions.length;
      pageCount += 1;
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    const drainMs = performance.now() - startedAt;

    expect(listedCount).toBe(SUMMARY_CACHE_COUNT_LIMIT);
    expect(pageCount).toBe(Math.ceil(SUMMARY_CACHE_COUNT_LIMIT / 80));
    expect(cursor).toBeUndefined();
    expect(onSummaryDiscovery).toHaveBeenCalledTimes(1);
    expect(reader.getDiagnostics().summaryCount).toBeLessThanOrEqual(SUMMARY_CACHE_COUNT_LIMIT);
    expect(reader.getDiagnostics().summaryBytes).toBeLessThanOrEqual(SUMMARY_CACHE_TEXT_LIMIT);
    expect(reader.getDiagnostics().resumeAliasCount).toBeLessThanOrEqual(SUMMARY_CACHE_COUNT_LIMIT);
    expect(reader.getDiagnostics().contentAliasCount).toBeLessThanOrEqual(SUMMARY_CACHE_COUNT_LIMIT);
    await expect(reader.listExternalSessions({ ...request, cursor: finalPageCursor! }))
      .rejects.toThrow("Invalid external sessions cursor.");
    console.info(JSON.stringify({
      evidence: "sessions-summary-snapshot-cap",
      discoveredCount: SUMMARY_CACHE_COUNT_LIMIT + 1,
      drainMs: Number(drainMs.toFixed(3)),
      listedCount,
      pageCount,
      ...reader.getDiagnostics(),
    }));
  }, RESOURCE_TEST_TIMEOUT_MS);

  it("keeps summaries beyond the cache cap reachable through a fresh query", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    await writeCodexSummaryFixtures(codexHome, SUMMARY_CACHE_COUNT_LIMIT + 25, "/fixture/project");
    const oldestId = `summary-fixture-${String(SUMMARY_CACHE_COUNT_LIMIT + 24).padStart(5, "0")}`;
    await writeFile(
      path.join(codexHome, "session_index.jsonl"),
      JSON.stringify({ id: oldestId, thread_name: "Late unique query target" }),
      "utf8",
    );
    const reader = createExternalSessionsReader({ codexHome });

    const queried = await reader.listExternalSessions({
      projects: [{ id: "A", label: "Fixture project", rootPath: "/fixture/project" }],
      query: "Late unique query target",
      limit: 10,
    });

    expect(queried.total).toBe(1);
    expect(queried.sessions).toHaveLength(1);
    expect(queried.sessions[0]?.title).toBe("Late unique query target");
    expect(reader.getDiagnostics().summaryCount).toBeLessThanOrEqual(SUMMARY_CACHE_COUNT_LIMIT);
  }, RESOURCE_TEST_TIMEOUT_MS);

  it("bounds revision-driven resume aliases across repeated refreshes", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(sessionDir, { recursive: true });
    const file = path.join(sessionDir, "refreshing.jsonl");
    await writeFile(file, codexLines({ id: "refreshing", cwd: "/repo", title: "Refreshing session" }));

    vi.resetModules();
    vi.doMock("../shared/sessions-ipc.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../shared/sessions-ipc.js")>(),
      SUMMARY_CACHE_COUNT_LIMIT: 3,
    }));
    try {
      const { createExternalSessionsReader: createReaderWithSmallAliasBound } = await import("./external-sessions.js");
      const reader = createReaderWithSmallAliasBound({ codexHome });
      for (let revision = 0; revision < 5; revision += 1) {
        const when = new Date(Date.parse("2026-07-20T12:00:00.000Z") + revision * 60_000);
        await utimes(file, when, when);
        const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/repo" }] });
        expect(listed.sessions[0]?.title).toBe("Refreshing session");
      }

      expect(reader.getDiagnostics().resumeAliasCount).toBe(3);
      expect(reader.getDiagnostics().contentAliasCount).toBe(1);
    } finally {
      vi.doUnmock("../shared/sessions-ipc.js");
      vi.resetModules();
    }
  });

  it("keeps summary cache and active snapshot bytes bounded", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
    await mkdir(sessionDir, { recursive: true });
    await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(
      path.join(sessionDir, `byte-summary-${index}.jsonl`),
      codexLines({ id: `byte-summary-${index}`, cwd: "/repo", title: "x".repeat(400) }),
    )));
    vi.resetModules();
    vi.doMock("../shared/sessions-ipc.js", async (importOriginal) => ({
      ...await importOriginal<typeof import("../shared/sessions-ipc.js")>(),
      SUMMARY_CACHE_TEXT_LIMIT: 2_000,
    }));
    try {
      const { createExternalSessionsReader: createReaderWithSmallByteCache } = await import("./external-sessions.js");
      const reader = createReaderWithSmallByteCache({ codexHome });
      const listed = await reader.listExternalSessions({ projects: [], limit: 5 });

      expect(listed.total).toBeLessThan(5);
      expect(listed.sessions).toHaveLength(listed.total);
      expect(listed.nextCursor).toBeNull();
      expect(reader.getDiagnostics().summaryBytes).toBeLessThanOrEqual(2_000);
    } finally {
      vi.doUnmock("../shared/sessions-ipc.js");
      vi.resetModules();
    }
  });

  it("reads the latest six messages of a 10 MiB 100k-line transcript within the reference budget", async () => {
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const resource = await writeLargeCodexTranscriptFixture(codexHome);
    const reader = createExternalSessionsReader({ codexHome });
    const listed = await reader.listExternalSessions({ projects: [{ id: "A", label: "Repo", rootPath: "/fixture/project" }], limit: 1 });
    const large = listed.sessions.find((session) => session.contentSessionKey === "external-codex:resource-100k-lines")!;
    const startedAt = performance.now();
    const first = await reader.readTranscriptPage({ sessionKey: large.sessionKey });
    const firstPageMs = performance.now() - startedAt;

    expect(resource.lineCount).toBe(100_000);
    expect(resource.size).toBeGreaterThanOrEqual(10 * 1024 * 1024);
    expect(first.blocks).toHaveLength(6);
    expect(first.blocks.every((block) => block.text === "Deterministic resource transcript payload repeated for streaming evidence.")).toBe(true);
    expect(first.nextCursor).toBeNull();
    if (process.env.ALFRED_ENFORCE_SESSIONS_REFERENCE_TIMING === "1") {
      expect(firstPageMs).toBeLessThanOrEqual(750);
    }
    console.info(JSON.stringify({
      evidence: "sessions-first-page-resource",
      fileBytes: resource.size,
      firstPageMs: Number(firstPageMs.toFixed(3)),
      latestMessageCount: first.blocks.length,
      lineCount: resource.lineCount,
      referenceBudgetMs: 750,
      timingEnforced: process.env.ALFRED_ENFORCE_SESSIONS_REFERENCE_TIMING === "1",
    }));
  }, RESOURCE_TEST_TIMEOUT_MS);
});

async function transcriptFixture(id: string, records: Array<unknown>): Promise<{ codexHome: string; file: string }> {
  const codexHome = temporaryDirectory("alfred-codex-home-");
  const sessionDir = path.join(codexHome, "sessions", "2026", "07", "20");
  await mkdir(sessionDir, { recursive: true });
  const file = path.join(sessionDir, `${id}.jsonl`);
  await writeFile(file, records.map((record) => typeof record === "string" ? record : JSON.stringify(record)).join("\n"));
  return { codexHome, file };
}

async function readText(file: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(file, "utf8");
}

function decodeCursor(value: string): { offset: number; revision: string } {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as { offset: number; revision: string };
}

function codexLines({ cwd, id, title }: { cwd: string; id: string; title: string }): string {
  return [
    JSON.stringify({
      timestamp: "2026-07-20T10:00:00.000Z",
      type: "session_meta",
      payload: { id, cwd, timestamp: "2026-07-20T09:59:00.000Z", model: "gpt-5.5", originator: "Codex Desktop" },
    }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: title }] },
    }),
  ].join("\n");
}

describe("Claude Code transcripts", () => {
  const conversation = "6f1c2a4e-8b1d-4c3e-9f2a-0d5e7b8c9a10";
  const record = (value: Record<string, unknown>) => `${JSON.stringify({ sessionId: conversation, ...value })}\n`;

  async function claudeTranscript(lines: (projectRoot: string) => string[], options: { titles?: string[] } = {}) {
    const claudeHome = temporaryDirectory("alfred-claude-home-");
    const codexHome = temporaryDirectory("alfred-codex-home-");
    const projectRoot = path.join(claudeHome, "repo");
    const folder = path.join(claudeHome, "projects", "-repo");
    await mkdir(projectRoot, { recursive: true });
    await mkdir(path.join(folder, conversation, "subagents"), { recursive: true });
    await mkdir(path.join(folder, "vercel-plugin"), { recursive: true });
    await writeFile(path.join(folder, `${conversation}.jsonl`), [...lines(projectRoot), ...(options.titles ?? [])].join(""));
    await writeFile(path.join(folder, conversation, "subagents", "agent-a1b2c3.jsonl"), [
      record({ type: "user", isSidechain: true, cwd: projectRoot, message: { role: "user", content: "Search the tests" } }),
    ].join(""));
    await writeFile(path.join(folder, "vercel-plugin", "skill-injections.jsonl"), "{}\n");
    const reader = createExternalSessionsReader({ codexHome, claudeHome });
    return { reader, projectRoot, projects: [{ id: "A", label: "Alfred", rootPath: projectRoot }] };
  }

  function conversationLines(projectRoot: string): string[] {
    return [
      record({ type: "user", isMeta: true, cwd: projectRoot, message: { role: "user", content: "<local-command-caveat>Caveat</local-command-caveat>" } }),
      record({ type: "user", cwd: projectRoot, gitBranch: "feature-x", message: { role: "user", content: "<system-reminder>ctx</system-reminder>Fix the flaky test" } }),
      record({
        type: "assistant",
        cwd: projectRoot,
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Fixed it." }, { type: "tool_use", name: "Bash", input: {} }],
        },
      }),
      record({ type: "user", cwd: projectRoot, message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }),
      record({ type: "user", cwd: projectRoot, message: { role: "user", content: "<task-notification>done</task-notification>" } }),
    ];
  }

  it("lists a conversation under its project with Claude Code's own title and branch", async () => {
    const { reader, projectRoot, projects } = await claudeTranscript(conversationLines, {
      titles: [record({ type: "ai-title", aiTitle: "Flaky test fix" }), record({ type: "custom-title", customTitle: "My flaky fix" }), record({ type: "ai-title", aiTitle: "Later AI title" })],
    });
    const listed = await reader.listExternalSessions({ projects });

    const main = listed.sessions.find((session) => session.contentSessionKey === `external-claude:${conversation}`);
    expect(main).toMatchObject({
      source: "external-claude",
      kind: "claude",
      title: "My flaky fix",
      snippet: "Fix the flaky test",
      branch: "feature-x",
      model: "claude-opus-5-5",
      project: { id: "A" },
      lifecycle: "resumable",
    });
    // A subagent's run hangs under its conversation and cannot be resumed; a plugin's log is not a transcript.
    const subagent = listed.sessions.find((session) => session.parentContentSessionKey === `external-claude:${conversation}`);
    expect(subagent).toMatchObject({ lifecycle: "read-only", title: "Search the tests" });
    expect(listed.sessions).toHaveLength(2);
    await expect(reader.resolveExternalSession(subagent!.sessionKey)).resolves.toEqual({ kind: "none" });

    await expect(reader.resolveExternalSession(main!.sessionKey)).resolves.toEqual({
      kind: "resume",
      projectId: "A",
      cwd: projectRoot,
      sessionId: conversation,
      agentKind: "claude",
    });
  });

  it("falls back to the generated title, then to the first prompt you typed", async () => {
    const generated = await claudeTranscript(conversationLines, { titles: [record({ type: "ai-title", aiTitle: "Flaky test fix" })] });
    const byAi = await generated.reader.listExternalSessions({ projects: [] });
    expect(byAi.sessions.find((session) => !session.parentContentSessionKey)?.title).toBe("Flaky test fix");

    const untitled = await claudeTranscript(conversationLines);
    const byPrompt = await untitled.reader.listExternalSessions({ projects: [] });
    expect(byPrompt.sessions.find((session) => !session.parentContentSessionKey)?.title).toBe("Fix the flaky test");
  });

  it("reads the conversation without Claude Code's own turns, thinking or tool calls", async () => {
    const { reader } = await claudeTranscript((projectRoot) => [
      ...conversationLines(projectRoot),
      record({ type: "user", cwd: projectRoot, message: { role: "user", content: "<command-name>/review</command-name>\n<command-args>PR 12</command-args>" } }),
    ]);
    const listed = await reader.listExternalSessions({ projects: [] });
    const main = listed.sessions.find((session) => !session.parentContentSessionKey)!;

    const page = await reader.readTranscriptPage({ sessionKey: main.sessionKey });
    expect(page.blocks.map((block) => block.kind === "message" ? `${block.role}: ${block.text}` : block.text)).toEqual([
      "user: Fix the flaky test",
      "assistant: Fixed it.",
      "user: /review PR 12",
    ]);
  });
});
