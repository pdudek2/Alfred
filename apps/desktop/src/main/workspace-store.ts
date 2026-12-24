import path from "node:path";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import {
  createPersistedDesktopStateStore,
  DEFAULT_WORKSPACE,
  normalizeDesktopState,
  type DesktopStateSnapshot,
  type PersistedDesktopStateStore,
  type PersistedDesktopStateStoreOptions,
} from "./persisted-desktop-state.js";
import { shortLabelForWorkspace } from "../shared/workspace-label.js";
import type {
  WorkspaceBindFolderRequest,
  WorkspaceRootStatus,
  WorkspaceStateSetRequest,
  WorkspaceStateSnapshot,
} from "../shared/workspace-ipc.js";

const execFileAsync = promisify(execFile);

export type WorkspaceStore = {
  bindWorkspaceToPath(request: WorkspaceBindFolderRequest & { rootPath: string }): Promise<WorkspaceStateSnapshot>;
  createWorkspaceFromPath(rootPath: string): Promise<WorkspaceStateSnapshot>;
  getWorkspaceState(): Promise<WorkspaceStateSnapshot>;
  setWorkspaceState(request: WorkspaceStateSetRequest): Promise<WorkspaceStateSnapshot>;
};

export type WorkspaceStoreOptions = PersistedDesktopStateStoreOptions & {
  defaultRootPath?: string;
  persistedStateStore?: PersistedDesktopStateStore;
  resolveGitBranch?: (rootPath: string) => Promise<string | undefined>;
  resolveRootStatus?: (rootPath: string) => Promise<WorkspaceRootStatus>;
};

export function createWorkspaceStore(options: WorkspaceStoreOptions = {}): WorkspaceStore {
  const persistedStateStore = options.persistedStateStore ?? createPersistedDesktopStateStore(options);

  return {
    async bindWorkspaceToPath(request): Promise<WorkspaceStateSnapshot> {
      const workspaceId = request.workspaceId.trim();
      const normalizedRootPath = request.rootPath.trim();
      const current = await persistedStateStore.getState();
      if (!workspaceId || !normalizedRootPath) return annotateMissingRoots(current);

      const label = path.basename(normalizedRootPath) || normalizedRootPath;
      const gitBranch = await (options.resolveGitBranch ?? resolveGitBranch)(normalizedRootPath);
      const next = await persistedStateStore.updateState((latest) => ({
        ...latest,
        workspaces: latest.workspaces.map((workspace) => {
          if (workspace.id !== workspaceId) return workspace;
          const { gitBranch: _previousGitBranch, ...workspaceWithoutBranch } = workspace;
          return {
            ...workspaceWithoutBranch,
            label,
            shortLabel: shortLabelForWorkspace(label),
            rootPath: normalizedRootPath,
            ...(gitBranch === undefined ? {} : { gitBranch }),
          };
        }),
        activeWorkspaceId: latest.workspaces.some((workspace) => workspace.id === workspaceId)
          ? workspaceId
          : latest.activeWorkspaceId,
      }));

      return annotateMissingRoots(next);
    },

    async createWorkspaceFromPath(rootPath: string): Promise<WorkspaceStateSnapshot> {
      const normalizedRootPath = rootPath.trim();
      const current = await persistedStateStore.getState();
      if (!normalizedRootPath) return annotateMissingRoots(current);

      const label = path.basename(normalizedRootPath) || normalizedRootPath;
      const gitBranch = await (options.resolveGitBranch ?? resolveGitBranch)(normalizedRootPath);
      const next = await persistedStateStore.updateState((latest) => {
        const existing = latest.workspaces.find((workspace) => workspace.rootPath === normalizedRootPath);
        if (existing) return { ...latest, activeWorkspaceId: existing.id };

        const { closedWorkspaces = [], ...rest } = latest;
        // A closed project's sessions still carry its id, so its folder brings it back and no other folder takes the id.
        const closed = closedWorkspaces.find((workspace) => workspace.rootPath === normalizedRootPath);
        const stillClosed = closedWorkspaces.filter((workspace) => workspace !== closed);
        const heldIds = [
          ...[...latest.workspaces, ...closedWorkspaces].map((workspace) => workspace.id),
          ...latest.restoredTerminalSessions.flatMap((session) => session.workspaceId ?? []),
        ];
        const workspace = {
          ...(closed ?? {
            id: uniqueWorkspaceId(label, heldIds),
            label,
            shortLabel: shortLabelForWorkspace(label),
            rootPath: normalizedRootPath,
          }),
          ...(gitBranch === undefined ? {} : { gitBranch }),
        };

        return {
          ...rest,
          ...(stillClosed.length > 0 ? { closedWorkspaces: stillClosed } : {}),
          workspaces: [...latest.workspaces, workspace],
          activeWorkspaceId: workspace.id,
        };
      });

      return annotateMissingRoots(next);
    },

    async getWorkspaceState(): Promise<WorkspaceStateSnapshot> {
      const state = await ensureDefaultWorkspaceRoot(await persistedStateStore.getState());
      return annotateMissingRoots(await refreshWorkspaceBranches(state));
    },

    async setWorkspaceState(request: WorkspaceStateSetRequest): Promise<WorkspaceStateSnapshot> {
      const normalized = normalizeDesktopState(request);
      const workspaceState = toWorkspaceState(normalized);
      const next = await persistedStateStore.updateState(({ closedWorkspaces: currentClosed, ...current }) => {
        const closedWorkspaces = request.closedWorkspaces === undefined ? currentClosed : normalized.closedWorkspaces;
        return { ...current, ...workspaceState, ...(closedWorkspaces ? { closedWorkspaces } : {}) };
      });
      return annotateMissingRoots(next);
    },
  };

  async function ensureDefaultWorkspaceRoot(state: DesktopStateSnapshot): Promise<DesktopStateSnapshot> {
    const defaultRootPath = options.defaultRootPath?.trim();
    if (!defaultRootPath) return state;

    const normalizedRootPath = path.resolve(defaultRootPath);
    const defaultWorkspace = state.workspaces.find((workspace) => workspace.id === DEFAULT_WORKSPACE.id);
    if (!defaultWorkspace || defaultWorkspace.rootPath) return state;

    const gitBranch = await (options.resolveGitBranch ?? resolveGitBranch)(normalizedRootPath);
    return persistedStateStore.updateState((current) => ({
      ...current,
      workspaces: current.workspaces.map((workspace) => {
        if (workspace.id !== DEFAULT_WORKSPACE.id || workspace.rootPath) return workspace;
        // The first project is named after its folder, unless you have already renamed it.
        const label = workspace.label === DEFAULT_WORKSPACE.label
          ? path.basename(normalizedRootPath) || workspace.label
          : workspace.label;
        return {
          ...workspace,
          label,
          shortLabel: label === workspace.label ? workspace.shortLabel : shortLabelForWorkspace(label),
          rootPath: normalizedRootPath,
          ...(gitBranch === undefined ? {} : { gitBranch }),
        };
      }),
    }));
  }

  async function refreshWorkspaceBranches(state: DesktopStateSnapshot): Promise<DesktopStateSnapshot> {
    let changed = false;
    const previousById = new Map<string, { rootPath: string | undefined; gitBranch: string | undefined }>(
      state.workspaces.map((workspace) => [workspace.id, {
        rootPath: workspace.rootPath,
        gitBranch: workspace.gitBranch,
      }]),
    );
    const workspaces: WorkspaceStateSnapshot["workspaces"] = await Promise.all(
      state.workspaces.map(async (workspace) => {
        if (!workspace.rootPath) return workspace;
        const gitBranch = await (options.resolveGitBranch ?? resolveGitBranch)(workspace.rootPath);
        if (workspace.gitBranch === gitBranch) return workspace;
        changed = true;
        if (gitBranch === undefined) {
          const { gitBranch: _staleGitBranch, ...withoutGitBranch } = workspace;
          return withoutGitBranch;
        }
        return { ...workspace, gitBranch };
      }),
    );

    if (!changed) return persistedStateStore.getState();
    const refreshedById = new Map<string, { rootPath: string | undefined; gitBranch: string | undefined }>(workspaces.map((workspace) => [workspace.id, {
      rootPath: workspace.rootPath,
      gitBranch: workspace.gitBranch,
    }]));
    return persistedStateStore.updateState((current) => ({
      ...current,
      workspaces: current.workspaces.map((workspace) => {
        const refreshed = refreshedById.get(workspace.id);
        const previous = previousById.get(workspace.id);
        if (
          !refreshed
          || !previous
          || workspace.rootPath !== previous.rootPath
          || workspace.gitBranch !== previous.gitBranch
        ) return workspace;
        if (refreshed.gitBranch === undefined) {
          const { gitBranch: _staleGitBranch, ...withoutGitBranch } = workspace;
          return withoutGitBranch;
        }
        return { ...workspace, gitBranch: refreshed.gitBranch };
      }),
    }));
  }

  async function annotateMissingRoots(state: DesktopStateSnapshot): Promise<WorkspaceStateSnapshot> {
    const workspaces = await Promise.all(
      state.workspaces.map(async (workspace) => {
        if (!workspace.rootPath) return { ...workspace };
        const rootStatus = await (options.resolveRootStatus ?? resolveRootStatus)(workspace.rootPath);
        return rootStatus === "missing" ? { ...workspace, rootStatus } : { ...workspace };
      }),
    );
    return {
      workspaces,
      activeWorkspaceId: state.activeWorkspaceId,
      ...(state.closedWorkspaces ? { closedWorkspaces: state.closedWorkspaces.map((workspace) => ({ ...workspace })) } : {}),
    };
  }
}

function toWorkspaceState(state: WorkspaceStateSnapshot): WorkspaceStateSnapshot {
  return {
    workspaces: state.workspaces.map((workspace) => ({ ...workspace })),
    activeWorkspaceId: state.activeWorkspaceId,
  };
}

async function resolveGitBranch(rootPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", rootPath, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeout: 1500,
    });
    const branch = stdout.trim();
    if (!branch || branch === "HEAD") return undefined;
    return branch;
  } catch {
    return undefined;
  }
}

async function resolveRootStatus(rootPath: string): Promise<WorkspaceRootStatus> {
  try {
    return (await stat(rootPath)).isDirectory() ? "available" : "missing";
  } catch {
    return "missing";
  }
}

function uniqueWorkspaceId(label: string, existingIds: string[]): string {
  const used = new Set(existingIds);
  const base = label
    .trim()
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toUpperCase() || "WORKSPACE";
  let candidate = base;
  let suffix = 2;

  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }

  return candidate;
}
