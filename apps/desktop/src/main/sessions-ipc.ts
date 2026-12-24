import { trustedIpc } from "./trusted-ipc.js";
import { app } from "electron";
import os from "node:os";
import path from "node:path";
import { createExternalSessionsReader } from "./external-sessions.js";
import { isAllowedWorkspacePath } from "./workspace-path.js";
import { sessionsChannels, type ReadTranscriptPageRequest, type ReadTranscriptRequest, type ResolveExternalSessionResult, type TranscriptBlock, type TranscriptPage } from "../shared/sessions-ipc.js";
import type { SessionsProjectInput } from "../shared/sessions-ipc.js";
import type { WorkspaceStore } from "./workspace-store.js";

type SessionsReader = ReturnType<typeof createExternalSessionsReader>;
type RegisterSessionsOptions = {
  codexHome?: string;
  claudeHome?: string;
  reader?: SessionsReader;
  workspaceStore?: WorkspaceStore;
};

export function registerSessionsIpc(options: RegisterSessionsOptions = {}): void {
  const reader = options.reader ?? createExternalSessionsReader({
    codexHome: options.codexHome ?? defaultCodexHome(),
    claudeHome: options.claudeHome ?? defaultClaudeHome(),
  });
  let mutationQueue = Promise.resolve();

  const queueMutation = <T>(mutation: () => Promise<T> | T): Promise<T> => {
    const operation = mutationQueue.then(mutation, mutation);
    mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  };
  const authoritativeProjects = async (request: unknown): Promise<SessionsProjectInput[]> => {
    if (!options.workspaceStore) return sanitizeProjectsFromRequest(request);
    const state = await options.workspaceStore.getWorkspaceState();
    return state.workspaces
      .map((workspace) => ({
        id: workspace.id,
        label: workspace.label,
        ...(workspace.rootPath === undefined ? {} : { rootPath: workspace.rootPath }),
      }));
  };

  trustedIpc.handle(sessionsChannels.listExternal, async (_event, request) => {
    const sanitizedRequest = sanitizeListRequest(request, await authoritativeProjects(request));
    return queueMutation(() => reader.listExternalSessions(sanitizedRequest));
  });
  trustedIpc.handle(sessionsChannels.releaseListSnapshot, (_event, request) => {
    if (!isListSnapshotReleaseRequest(request)) throw new Error("Invalid external sessions snapshot release request.");
    return queueMutation(() => reader.releaseListSnapshot(request));
  });
  trustedIpc.handle(sessionsChannels.resolveExternal, async (_event, request): Promise<ResolveExternalSessionResult> => {
    const result = await reader.resolveExternalSession(request);
    if (result.kind !== "resume" || !options.workspaceStore) return result;
    const state = await options.workspaceStore.getWorkspaceState();
    const workspace = state.workspaces.find((candidate) => candidate.id === result.projectId);
    return await pathMatchesWorkspace(result.cwd, workspace?.rootPath)
      ? result
      : { kind: "add-project" };
  });
  trustedIpc.handle(sessionsChannels.readTranscriptPage, async (_event, request): Promise<TranscriptPage> => {
    if (!isTranscriptPageRequest(request)) throw new Error("Invalid transcript page request.");
    return queueMutation(() => reader.readTranscriptPage(request));
  });
  trustedIpc.handle(sessionsChannels.readTranscript, async (_event, request): Promise<TranscriptBlock[]> => {
    if (!isTranscriptRequest(request)) throw new Error("Invalid transcript request.");
    return reader.readTranscript(request);
  });
  trustedIpc.handle(sessionsChannels.getDiagnostics, () => queueMutation(() => reader.getDiagnostics()));
}

function isListSnapshotReleaseRequest(value: unknown): value is { cursor: string } {
  return typeof value === "object" && value !== null
    && typeof (value as { cursor?: unknown }).cursor === "string"
    && (value as { cursor: string }).cursor.length > 0;
}

function isTranscriptPageRequest(value: unknown): value is ReadTranscriptPageRequest {
  return isTranscriptRequest(value)
    && ((value as { cursor?: unknown }).cursor === undefined || typeof (value as { cursor?: unknown }).cursor === "string");
}

function isTranscriptRequest(value: unknown): value is ReadTranscriptRequest {
  return typeof value === "object" && value !== null
    && typeof (value as { sessionKey?: unknown }).sessionKey === "string"
    && (value as { sessionKey: string }).sessionKey.length > 0
    && ((value as { mode?: unknown }).mode === undefined || (value as { mode?: unknown }).mode === "conversation" || (value as { mode?: unknown }).mode === "raw");
}

export function defaultCodexHome(): string { return process.env.CODEX_HOME ?? path.join(app?.getPath?.("home") ?? os.homedir(), ".codex"); }
export function defaultClaudeHome(): string { return process.env.CLAUDE_CONFIG_DIR ?? path.join(app?.getPath?.("home") ?? os.homedir(), ".claude"); }

function sanitizeListRequest(
  request: unknown,
  projects: SessionsProjectInput[],
): { projects: SessionsProjectInput[]; query?: string; cursor?: string; limit?: number } {
  const value = typeof request === "object" && request !== null ? request as {
    query?: unknown;
    cursor?: unknown;
    limit?: unknown;
  } : {};
  return {
    projects,
    ...(typeof value.query === "string" ? { query: value.query } : {}),
    ...(typeof value.cursor === "string" ? { cursor: value.cursor } : {}),
    ...(typeof value.limit === "number" ? { limit: value.limit } : {}),
  };
}

function sanitizeProjectsFromRequest(request: unknown): SessionsProjectInput[] {
  if (typeof request !== "object" || request === null || !Array.isArray((request as { projects?: unknown }).projects)) return [];
  return (request as { projects: unknown[] }).projects.flatMap((project) => {
    if (typeof project !== "object" || project === null) return [];
    const candidate = project as { id?: unknown; label?: unknown; rootPath?: unknown };
    if (typeof candidate.id !== "string" || typeof candidate.label !== "string") return [];
    return [{
      id: candidate.id,
      label: candidate.label,
      ...(typeof candidate.rootPath === "string" ? { rootPath: candidate.rootPath } : {}),
    }];
  });
}

async function pathMatchesWorkspace(
  cwd: string,
  rootPath: string | undefined,
): Promise<boolean> {
  const root = rootPath ? path.resolve(rootPath) : undefined;
  if (!cwd || !root) return false;
  return isAllowedWorkspacePath(cwd, [root]);
}
