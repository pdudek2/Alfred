import { isTrustedIpcRecipient, trustedIpc } from "./trusted-ipc.js";
import { redactText } from "@alfred/schema";
import { BrowserWindow } from "electron";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  appendActivityEvent,
  classifyTerminalOutputChunk,
  pendingRuntimeBlocker,
  runtimeBlockerReason,
  shellShowedLine,
  type SessionActivityEvent,
  type TerminalOutputActivityChunkResult,
  type TerminalOutputActivityStreamState,
} from "../shared/session-activity.js";
import {
  AGENT_COMMANDS,
  DEEPSEEK_MODEL,
  agentOfCommand,
  isCodingAgentKind,
  isDeepSeekLaunch,
  launchedAgent,
  normalizeAgentCommand,
} from "../shared/agent-command.js";
import type { PreviewPasteOutcome } from "../shared/preview-ipc.js";
import { normalizeSessionTitle } from "../shared/session-title.js";
import { changedFiles, tallyTranscriptChanges, workingFolder, type ChangeTally } from "./agent-changes.js";
import { runAgainWhileBusy } from "./run-again.js";
import { createGeminiWorkTree, openGeminiConversation } from "./gemini-sessions.js";
import { resolveWorkTree } from "./git-work-tree.js";
import { agentConversationTitle } from "./agent-titles.js";
import { createCodexImageIndex } from "./codex-images.js";
import { scratchWorkspacePath } from "./codex-scratch.js";
import {
  terminalChannels,
  type PersistedTerminalSessionSnapshot,
  type TerminalAgentSignal,
  type TerminalChangeStats,
  type TerminalFileChange,
  type TerminalWorkTree,
  type TerminalCodexImagesRequest,
  type TerminalCodexImagesResult,
  type TerminalCreateRequest,
  type TerminalCreateResult,
  type TerminalForgetRequest,
  type TerminalForgetResult,
  type TerminalForegroundAgentKind,
  type TerminalExitEvent,
  type TerminalKillRequest,
  type TerminalListResult,
  type TerminalReconcileRequest,
  type TerminalReconcileResult,
  type TerminalRenameRequest,
  type TerminalResumeTarget,
  type TerminalResizeRequest,
  type TerminalSessionSnapshot,
  type TerminalSessionId,
  type TerminalSessionSource,
  type TerminalSnapshotRequest,
  type TerminalSnapshotResult,
  type TerminalPasteRequest,
  type TerminalWriteRequest,
  type TerminalWorkerReply,
  type TerminalWorkerRequest,
} from "../shared/terminal-ipc.js";
import { terminalTail } from "../shared/terminal-tail.js";
import {
  CODEX_LAUNCH_ARGS,
  isTerminalReport,
  isShellProcess,
  parseOsc,
  parseOsc9,
  signalFromGeminiStatus,
  withoutTerminalQueries,
  parseProgramStatus,
  signalFromOsc9,
  type ProgramStatusReport,
  type AgentSignalBridge,
  type AgentSignalUpdate,
} from "./agent-signals.js";
import type { AgentEventLog } from "./agent-events.js";
import { checkSafety } from "./alfred-safety.js";
import {
  DEFAULT_PRIVACY_SETTINGS,
  MAX_PERSISTED_TERMINAL_SCROLLBACK_LENGTH,
  SCROLLBACK_REDACTION_MARGIN,
  persistedSessionIdentity,
  sanitizePersistedTerminalSession,
  type DesktopPrivacySettings,
  type PersistedDesktopStateStore,
} from "./persisted-desktop-state.js";
import { exitReason, sessionExitSentence } from "../shared/activity-presentation.js";
import { canonicalWorkspacePath, isAllowedWorkspacePath } from "./workspace-path.js";
import {
  alfredNotice,
  createWorkerTools,
  workerState,
  WorkerToolError,
  type WorkerHost,
  type WorkerRecord,
  type WorkerStartRequest,
} from "./worker-tools.js";

type PtyProcess = import("node-pty").IPty;
type NodePtyModule = typeof import("node-pty");
type TerminalIpcOptions = {
  /** Where Claude and Codex send the events Alfred keeps on record. */
  agentEvents?: AgentEventLog | null;
  /** Hooks and notifications that let Claude and Codex report their own state. */
  agentSignals?: AgentSignalBridge | null;
  allowedCwdRoots?: () => Promise<string[]>;
  /** Variables Alfred loaded for itself (repo .env); never inherited by terminal sessions. */
  appOnlyEnvKeys?: ReadonlySet<string>;
  /** The command line of the process in the foreground of a shell's terminal, from the shell's pid. */
  inspectForegroundCommand?: (shellPid: number) => Promise<string | undefined>;
  foregroundCommandDelayMs?: number;
  /** Where the worktrees go that Alfred makes for Gemini. */
  workTreesPath?: string;
  /** The conversation the `agy` with this pid has open. */
  inspectGeminiConversation?: (pid: number) => Promise<string | undefined>;
  isStagedCommandAllowed?: (request: Pick<TerminalCreateRequest, "args" | "clientId" | "command">) => Promise<boolean>;
  launchTicketTtlMs?: number;
  loadNodePty?: () => Promise<NodePtyModule>;
  requireLaunchTickets?: boolean;
  scratchRootPath?: string;
};

type LaunchTicket = {
  expiresAt: number;
  fingerprint: string;
  restoredClientId?: string;
};

type TerminalSession = {
  id: TerminalSessionId;
  clientId?: string;
  title: string;
  source: TerminalSessionSource;
  agentKind?: TerminalCreateResult["agentKind"];
  workspaceId?: string;
  cwd: string;
  createdAt: number;
  eventLogKey?: string;
  shell: string;
  command?: string;
  args?: string[];
  resumeTarget?: TerminalCreateResult["resumeTarget"];
  parentClientId?: string;
  buffer: string;
  activityEvents?: SessionActivityEvent[];
  activityStream: TerminalOutputActivityStreamState;
  commandInput: string;
  agentSignal?: TerminalAgentSignal | undefined;
  /** The agent asked something and has not moved on since. Your keys clear Needs you, but may only move through its menu. */
  questionOpen?: boolean | undefined;
  /** The agent's transcript, as its last hook named it. */
  transcriptPath?: string;
  changeTally?: ChangeTally;
  transcriptWatcher?: { path: string; watcher: FSWatcher };
  workTree?: TerminalWorkTree;
  namedByYou?: true;
  oscCarry: string;
  programStatusCarry: string;
  pasteModeCarry: string;
  /** The program asked for bracketed paste, so a pasted newline does not act as Enter. */
  bracketedPaste?: boolean | undefined;
  shellBusy?: boolean | undefined;
  /** The program holding a plain shell's foreground as a title ("pnpm dev"), once it has held it a while. */
  foregroundCommand?: string | undefined;
  /** The foreground process whose command line is being read, so each one is read once. */
  commandProbeProcess?: string | undefined;
  /** You have sent this session a message: input that ended with Enter. */
  promptSubmitted?: boolean | undefined;
  /** The agent reports its own turns, through hooks or Gemini's status reports, so its history does not come from its screen. */
  hooksLive?: boolean | undefined;
  /** Turn marks an orchestrator reads this session by, as its worker (worker-tools.ts). */
  lastPromptSeq?: number | undefined;
  lastTurnEndSeq?: number | undefined;
  /** When Claude last reported it is back at its prompt without a Stop hook: over for you, while its orchestrator goes by hooks. */
  lastIdleSeq?: number | undefined;
  /** When the last prompt went in, so a worker that never answers stops reading as working. */
  lastPromptAt?: number | undefined;
  lastAnswer?: string | undefined;
  /** Text you typed and have not sent with Enter or cleared with Ctrl-C, even across a turn end: Alfred's Enter must not send it. */
  typingDraft?: boolean | undefined;
  /** You had a draft when the agent asked its question; answering the question does not send it. */
  draftUnderQuestion?: boolean | undefined;
  /** The last input was one whole paste. */
  undoablePaste?: boolean | undefined;
  /** Its orchestrator stopped it, so its end is no news to wake that orchestrator with. */
  stoppedByOrchestrator?: boolean | undefined;
  foregroundAgentKind?: TerminalForegroundAgentKind | undefined;
  submittedAgentKind?: TerminalForegroundAgentKind | undefined;
  /** The foreground process last asked about, so each one is asked about once. */
  probedProcess?: string | undefined;
  lastActivityAt?: number;
  lastOutputAt?: number;
  persistLaunchData: boolean;
  pty: PtyProcess;
  /** Set while a repaint resize runs; the size a window asks for meanwhile waits here. */
  repaintResize?: { size?: { cols: number; rows: number } };
  /** Settles when the process has exited. */
  ptyExited?: Promise<void>;
  // PTY lifetime is app-scoped; BrowserWindows may close and reattach later.
  window?: BrowserWindow;
  ownerWindowId: number;
};

type RecentTerminalExit = {
  event: TerminalExitEvent;
  ownerWindowId: number;
  snapshot: TerminalSessionSnapshot;
};

const sessions = new Map<TerminalSessionId, TerminalSession>();
const restoredSessionSnapshots = new Map<string, PersistedTerminalSessionSnapshot>();
const forgottenClientIds = new Set<string>();
const recentTerminalExits = new Map<TerminalSessionId, RecentTerminalExit>();
// Spawned PTYs whose exit has not reached JS yet, including ones already removed from `sessions`.
// node-pty reports exit through a ThreadSafeFunction; if that call lands while Electron tears
// down Node, node-addon-api cannot throw into JS and aborts the process (uncaught Napi::Error).
const pendingPtyExits = new Set<Promise<void>>();
const require = createRequire(import.meta.url);
const NODE_PTY_HELPER_MODE = 0o755;
const MAX_BUFFER_LENGTH = 200_000;
// What saving gets: the tail it keeps and the margin redaction reads before it.
const MAX_PERSISTED_BUFFER_LENGTH = MAX_PERSISTED_TERMINAL_SCROLLBACK_LENGTH + SCROLLBACK_REDACTION_MARGIN;
const MAX_RECENT_TERMINAL_EXITS = 64;
const REPAINT_RESIZE_GAP_MS = 200;
/** More sent messages than a terminal's scrollback can show. */
const MAX_CODEX_VISIBLE_MESSAGES = 1_000;
let persistedStateStore: PersistedDesktopStateStore | null = null;
let persistenceHydrated = false;
let persistenceHydration: Promise<void> | null = null;
let persistenceHydrationMutations: Map<string, number> | null = null;
let persistenceGeneration = 0;
let persistDebounceMs = 250;
let persistTimer: NodeJS.Timeout | null = null;
// A terminal that never goes quiet must not hold back the save; the whole state file is rewritten, so not every chunk.
const PERSIST_MAX_WAIT_MS = 2_000;
// Output alone only grows scrollback, which a crash may lose.
const OUTPUT_PERSIST_WAIT_MS = 30_000;
let persistDeadline = 0;
let effectivePrivacySettings: DesktopPrivacySettings = { ...DEFAULT_PRIVACY_SETTINGS };
let privacyClearGeneration = 0;
// clearedSessions: an explicit Clear removed asleep sessions, so a late hydration must not bring them back.
let explicitPrivacyPolicy: { clearLaunchData: boolean; clearedSessions: boolean } | null = null;
/** One counter for every worker's prompts and turn ends, so they order even within one millisecond. */
let turnSeq = 0;
const workerListeners = new Set<() => void>();
/** Workers whose terminal ended or has not started yet, so their orchestrator still sees them. */
const offstageWorkers = new Map<string, WorkerRecord & { parentClientId: string; since: number }>();
const MAX_OFFSTAGE_WORKERS = 64;
/** A worker the window added but whose terminal never started stops counting after this. */
const WORKER_START_GRACE_MS = 2 * 60 * 1000;
const WORKER_REPLY_TIMEOUT_MS = 10_000;
/** Claude Code and Codex read an Enter that arrives with a paste as part of it; a separate one sends the message. */
const PASTE_SUBMIT_DELAY_MS = 150;
/** Workers an orchestrator started with its tools; only these wake it. */
const toolStartedWorkers = new Set<string>();
type WorkerNews = { title: string; ended: boolean };
/** What each orchestrator has not been told yet about its workers, by worker. */
const pendingWakes = new Map<string, Map<string, WorkerNews>>();
const wakeTimers = new Map<string, NodeJS.Timeout>();
// Work a restart must not cut short: launches and worker starts on their way, and pastes whose Enter is still to come.
let launchesInFlight = 0;
let workerStartsInFlight = 0;
let pasteSubmitsPending = 0;
/** Workers that finish close together reach their orchestrator in one message. */
const WAKE_BATCH_MS = 2_000;
/** A program that holds a shell's foreground this long names it; `ls` or `git status` names nothing. */
let foregroundCommandDelayMs = 1_000;
let inspectShellForeground: (shellPid: number) => Promise<string | undefined> = inspectForegroundCommand;

export function configureTerminalPersistence(
  store: PersistedDesktopStateStore,
  options: { debounceMs?: number } = {},
): void {
  persistedStateStore = store;
  persistenceHydrated = false;
  persistenceHydration = null;
  persistenceHydrationMutations = null;
  persistenceGeneration += 1;
  privacyClearGeneration += 1;
  effectivePrivacySettings = { ...DEFAULT_PRIVACY_SETTINGS };
  explicitPrivacyPolicy = null;
  restoredSessionSnapshots.clear();
  forgottenClientIds.clear();
  persistDebounceMs = options.debounceMs ?? 250;
}

export function resetTerminalPersistenceForTests(): void {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  persistedStateStore = null;
  persistenceHydrated = false;
  persistenceHydration = null;
  persistenceHydrationMutations = null;
  persistenceGeneration += 1;
  privacyClearGeneration += 1;
  effectivePrivacySettings = { ...DEFAULT_PRIVACY_SETTINGS };
  explicitPrivacyPolicy = null;
  restoredSessionSnapshots.clear();
  forgottenClientIds.clear();
  recentTerminalExits.clear();
  pendingPtyExits.clear();
  offstageWorkers.clear();
  workerListeners.clear();
  toolStartedWorkers.clear();
  pendingWakes.clear();
  for (const timer of wakeTimers.values()) clearTimeout(timer);
  wakeTimers.clear();
  launchesInFlight = 0;
  workerStartsInFlight = 0;
  pasteSubmitsPending = 0;
  persistDebounceMs = 250;
}

/**
 * What a restart would cut short, for the update banner to name; empty when Alfred is quiet. News that waits for an
 * orchestrator's next turn does not count: it may wait forever, and the orchestrator can still ask list_workers.
 */
export function restartBlockers(): string[] {
  const blockers: string[] = [];
  if (launchesInFlight > 0) blockers.push("a session that is starting");
  if (workerStartsInFlight > 0) blockers.push("a worker that is starting");
  if (pasteSubmitsPending > 0 || wakeTimers.size > 0) blockers.push("a message on its way to an agent");
  for (const session of sessions.values()) {
    if (!isAgentSession(session)) continue;
    // A turn stays open however long its tool runs quietly; only the agent's own report closes it.
    const turnClosedSeq = Math.max(session.lastTurnEndSeq ?? 0, session.lastIdleSeq ?? 0);
    if (session.agentSignal?.state === "needs-you") blockers.push(`${session.title} (needs you)`);
    else if ((session.lastPromptSeq ?? 0) > turnClosedSeq) blockers.push(`${session.title} (working)`);
    else if (session.typingDraft) blockers.push(`${session.title} (your draft)`);
  }
  return blockers;
}

/** The agents running now, by client id: a restart for an update resumes them afterwards. */
export function liveAgentClientIds(): string[] {
  return [...sessions.values()].flatMap((session) => (isAgentSession(session) && session.clientId ? [session.clientId] : []));
}

function countingLaunch<A extends unknown[], R>(launch: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    launchesInFlight += 1;
    try {
      return await launch(...args);
    } finally {
      launchesInFlight -= 1;
    }
  };
}

export function registerTerminalIpc(options: TerminalIpcOptions = {}): void {
  foregroundCommandDelayMs = options.foregroundCommandDelayMs ?? 1_000;
  inspectShellForeground = options.inspectForegroundCommand ?? inspectForegroundCommand;
  const launchTickets = new Map<string, LaunchTicket>();
  const restoredLaunchReservations = new Map<string, string>();
  const clientIdsInFlight = new Set<string>();
  const clientIdsBeingForgotten = new Set<string>();
  const launchPreparationsInFlight = new Map<string, number>();

  const codexImages = createCodexImageIndex();

  options.agentSignals?.setListener((sessionId, update, transcriptPath, conversationId) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    if (transcriptPath) {
      session.transcriptPath = transcriptPath;
      watchTranscript(session);
    }
    session.hooksLive = true;
    const resumeTarget = newConversation(session, conversationId);
    if (resumeTarget) session.resumeTarget = resumeTarget;
    const applied = applyAgentSignal(session, update, "hook", Date.now());
    sendSignalUpdate(session, { activities: applied.activities, agentSignal: applied.signal, ...(resumeTarget ? { resumeTarget } : {}) });
    if (resumeTarget) rememberSessionSnapshot(session);
    if (update.state === "your-turn") readAgentRecord(session);
    // An agent that writes the edit before the hook reports it changes nothing the watcher would see afterwards.
    else if (update.activity) void tallyAgentChanges(session);
  });

  const workerReplies = new Map<string, (reply: TerminalWorkerReply) => void>();
  trustedIpc.on(terminalChannels.workerReply, (_event, reply: TerminalWorkerReply) => {
    if (typeof reply?.requestId === "string") workerReplies.get(reply.requestId)?.(reply);
  });
  const workerHost: WorkerHost = {
    caller: (sessionId) => {
      const session = sessions.get(sessionId);
      return session?.clientId
        ? {
            clientId: session.clientId,
            title: session.title,
            isAgent: isAgentSession(session),
            isWorker: session.parentClientId !== undefined,
          }
        : undefined;
    },
    workersOf,
    startWorker: async (parentClientId, request) => {
      const worker = await requestWorker(parentClientId, request, workerReplies);
      const session = findLiveSessionByClientId(worker.clientId);
      if (session) markToolWorker(session, options.agentEvents);
      return worker;
    },
    send: (clientId, text) => {
      const session = findLiveSessionByClientId(clientId);
      if (!session) throw new WorkerToolError("The worker has ended.");
      // Pasted after the user's half-typed message, it would reach the worker as one message with theirs.
      if (session.typingDraft) {
        throw new WorkerToolError(
          "The user is typing in this worker's terminal. Wait for its turn to end with wait_for_worker, or ask the user.",
        );
      }
      typeIntoAgent(session, text);
    },
    stop: stopWorker,
    markSeen: (parentClientId, workerClientIds) => {
      const news = pendingWakes.get(parentClientId);
      for (const id of workerClientIds) news?.delete(id);
      if (news?.size === 0) pendingWakes.delete(parentClientId);
    },
    onChange: (listener) => {
      workerListeners.add(listener);
      return () => workerListeners.delete(listener);
    },
  };
  options.agentSignals?.setToolHandler(createWorkerTools(workerHost).call);

  // Codex shows a sent image as an unlinked [Image #1]; its rollout says which file that is.
  trustedIpc.handle(
    terminalChannels.codexImages,
    async (event, request: TerminalCodexImagesRequest): Promise<TerminalCodexImagesResult> => {
      const window = BrowserWindow.fromWebContents(event.sender);
      const session = [...sessions.values()].find(
        (candidate) => candidate.clientId === request?.clientId && window !== null && canAttachToWindow(candidate, window),
      );
      const { messages, index } = request ?? {};
      const validRequest = Array.isArray(messages)
        && messages.length <= MAX_CODEX_VISIBLE_MESSAGES
        && messages.every((message) => typeof message === "string")
        && Number.isInteger(index)
        && index >= 0
        && index < messages.length;
      if (!session?.transcriptPath || !isCodexSession(session) || !validRequest) return { images: {} };
      return { images: await codexImages.imagesFor(session.transcriptPath, messages, index) };
    },
  );

  trustedIpc.handle(terminalChannels.list, async (event): Promise<TerminalListResult> => {
    const window = BrowserWindow.fromWebContents(event.sender);

    if (!window) {
      return { sessions: [] };
    }

    await hydratePersistedTerminalSessions();
    const visibleSessions = [...sessions.values()].filter((session) => canAttachToWindow(session, window));
    const liveClientIds = new Set(
      visibleSessions.map((session) => session.clientId).filter((clientId): clientId is string => Boolean(clientId)),
    );

    for (const session of visibleSessions) {
      attachSessionWindow(session, window);
    }

    return {
      sessions: visibleSessions.map(toSnapshot),
      restoredSessions: [...restoredSessionSnapshots.values()].filter(
        (session) => !liveClientIds.has(session.clientId),
      ),
    };
  });

  trustedIpc.handle(
    terminalChannels.snapshot,
    async (event, request: TerminalSnapshotRequest): Promise<TerminalSnapshotResult> => {
      const session = getOwnedSession(event.sender, request.id);
      if (session) return toSnapshot(session);

      const window = BrowserWindow.fromWebContents(event.sender);
      const recentExit = recentTerminalExits.get(request.id);
      if (!window || !recentExit || !canAttachOwnerToWindow(recentExit.ownerWindowId, window)) return null;
      recentExit.ownerWindowId = window.id;
      return recentExit.snapshot;
    },
  );

  trustedIpc.handle(
    terminalChannels.reconcile,
    async (event, request: TerminalReconcileRequest): Promise<TerminalReconcileResult> => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window) return { state: "missing" };

      const session = sessions.get(request.id);
      if (
        session
        && canAttachToWindow(session, window)
        && (!request.clientId || request.clientId === session.clientId)
      ) {
        attachSessionWindow(session, window);
        repaintForegroundProgram(session);
        return { state: "running", snapshot: toSnapshot(session) };
      }

      const recentExit = recentTerminalExits.get(request.id);
      if (
        !recentExit
        || !canAttachOwnerToWindow(recentExit.ownerWindowId, window)
        || (request.clientId && request.clientId !== recentExit.event.clientId)
      ) {
        return { state: "missing" };
      }
      recentExit.ownerWindowId = window.id;
      return {
        state: "exited",
        snapshot: recentExit.snapshot,
        event: recentExit.event,
      };
    },
  );

  trustedIpc.handle(
    terminalChannels.prepareLaunch,
    countingLaunch(async (_event, request: TerminalCreateRequest) => {
      const safeRequest = validateTerminalCreateRequest(request);
      const preparedClientId = safeRequest.clientId;
      if (preparedClientId) {
        if (clientIdsBeingForgotten.has(preparedClientId)) {
          throw new Error("Session lifecycle operation is already in progress.");
        }
        launchPreparationsInFlight.set(
          preparedClientId,
          (launchPreparationsInFlight.get(preparedClientId) ?? 0) + 1,
        );
      }
      try {
        const isPersistedRestoredLaunch = await validateTerminalCommandApproval(
          safeRequest,
          options.isStagedCommandAllowed,
          { allowPersistedRestoredLaunch: true },
        );
        await resolveValidatedTerminalCwd(safeRequest, options);
        const launchTicketId = randomUUID();
        const expiresAt = Date.now() + (options.launchTicketTtlMs ?? 2 * 60 * 1000);
        const ticket: LaunchTicket = {
          expiresAt,
          fingerprint: launchFingerprint(safeRequest, options),
          ...(isPersistedRestoredLaunch && safeRequest.clientId
            ? { restoredClientId: safeRequest.clientId }
            : {}),
        };
        if (ticket.restoredClientId) {
          const previousTicketId = restoredLaunchReservations.get(ticket.restoredClientId);
          if (previousTicketId) {
            launchTickets.delete(previousTicketId);
          }
          restoredLaunchReservations.set(ticket.restoredClientId, launchTicketId);
        }
        launchTickets.set(launchTicketId, ticket);
        return { launchTicketId, expiresAt };
      } finally {
        if (preparedClientId) {
          const remaining = (launchPreparationsInFlight.get(preparedClientId) ?? 1) - 1;
          if (remaining > 0) {
            launchPreparationsInFlight.set(preparedClientId, remaining);
          } else {
            launchPreparationsInFlight.delete(preparedClientId);
          }
        }
      }
    }),
  );

  trustedIpc.handle(
    terminalChannels.create,
    countingLaunch(async (event, request: TerminalCreateRequest): Promise<TerminalCreateResult> => {
      const window = BrowserWindow.fromWebContents(event.sender);

      if (!window) {
        throw new Error("Terminal session requires an owning window.");
      }

      const safeRequest = validateTerminalCreateRequest(request);
      const reservedClientId = safeRequest.clientId;
      if (reservedClientId && clientIdsBeingForgotten.has(reservedClientId)) {
        throw new Error("Session lifecycle operation is already in progress.");
      }
      void hydratePersistedTerminalSessions();
      const launchClearGeneration = privacyClearGeneration;
      const launchStartedWithPersistence =
        effectivePrivacySettings.terminalScrollbackRetention !== "off";
      const requiresLaunchTicket = Boolean(options.requireLaunchTickets && requestRequiresLaunchTicket(safeRequest));
      if (requiresLaunchTicket) {
        consumeLaunchTicket(
          safeRequest,
          launchTickets,
          restoredLaunchReservations,
          options,
        );
      }
      if (reservedClientId) {
        if (clientIdsInFlight.has(reservedClientId) || findLiveSessionByClientId(reservedClientId)) {
          throw new Error("Terminal client id is already active.");
        }
        clientIdsInFlight.add(reservedClientId);
      }
      try {
        if (!requiresLaunchTicket) {
          await validateTerminalCommandApproval(safeRequest, options.isStagedCommandAllowed);
        }
      } catch (error) {
        if (reservedClientId) clientIdsInFlight.delete(reservedClientId);
        throw error;
      }
      let session: TerminalSession;
      try {
        const cwd = await resolveValidatedTerminalCwd(safeRequest, options);
        const restoredSnapshot = safeRequest.clientId && restoredSessionSnapshots.has(safeRequest.clientId)
          ? await matchingPersistedRestoredSnapshot(safeRequest)
          : null;
        await ensureScratchCwdExists(cwd, options.scratchRootPath);
        const nodePty = await (options.loadNodePty ?? loadNodePty)();
        const resolved = resolveCommand(safeRequest);
        const id = randomUUID();
        const metadata = sessionMetadata(id, safeRequest, cwd, resolved.command, Date.now());
        const eventLogKey = restoredSnapshot
          ? restoredSnapshot.eventLogKey ?? safeRequest.clientId
          : safeRequest.clientId && `${safeRequest.clientId}.${randomUUID().slice(0, 8)}`;
        const launchArgs = [
          ...(options.agentSignals
            ? options.agentSignals.launchArgs(safeRequest.command, {
              id,
              worker: parentClientId(safeRequest.parentClientId) !== undefined,
            })
            : safeRequest.command === "codex" ? CODEX_LAUNCH_ARGS : []),
          ...(options.agentEvents?.launchArgs({ id, clientId: eventLogKey }, safeRequest.command) ?? []),
        ];
        const deepSeek = deepSeekEnv(resolved.command, resolved.args);
        const gemini = agentOfCommand(safeRequest.command) === "gemini";
        const workTree = gemini ? await geminiWorkTree(safeRequest, cwd, restoredSnapshot?.workTree, options.workTreesPath) : undefined;
        const args = gemini ? resolved.args.filter((arg, index) => index !== 0 || arg !== WORKTREE_FLAG) : resolved.args;
        const pty = nodePty.spawn(resolved.command, [...launchArgs, ...args], {
          name: "xterm-256color",
          cols: normalizeDimension(request.cols, 80),
          rows: normalizeDimension(request.rows, 24),
          cwd: workTree?.root ?? cwd,
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(([key]) => !options.appOnlyEnvKeys?.has(key)
                // Claude Code prefers an Anthropic key over the token, and would send it to DeepSeek.
                && !(deepSeek && key === "ANTHROPIC_API_KEY")),
            ),
            // An app opened from Finder has no locale, and pbcopy, zsh and git then read UTF-8 as Mac Roman.
            ...(!process.env.LC_ALL && !process.env.LC_CTYPE && !process.env.LANG ? { LANG: "en_US.UTF-8" } : {}),
            TERM: "xterm-256color",
            COLORTERM: "truecolor",
            // xterm.js renders OSC 8 links. Claude Code links a sent [Image #N] to its file only when told so.
            FORCE_HYPERLINK: "1",
            ...options.agentSignals?.env(id, safeRequest.command),
            ...options.agentEvents?.env({ id, clientId: eventLogKey }, safeRequest.command),
            ...deepSeek,
          },
        });
        session = {
          ...metadata,
          ...(eventLogKey ? { eventLogKey } : {}),
          ...(workTree ? { workTree } : {}),
          ...(safeRequest.clientId && restoredSessionSnapshots.get(safeRequest.clientId)?.namedByYou ? { namedByYou: true as const } : {}),
          buffer: withoutTerminalQueries(restoredSnapshot?.buffer ?? ""),
          activityEvents: [],
          activityStream: { carry: "" },
          commandInput: "",
          oscCarry: "",
          programStatusCarry: "",
          pasteModeCarry: "",
          ownerWindowId: window.id,
          persistLaunchData: launchStartedWithPersistence
            && launchClearGeneration === privacyClearGeneration
            && effectivePrivacySettings.terminalScrollbackRetention !== "off",
          pty,
          window,
        };

        sessions.set(id, session);
        if (session.clientId && offstageWorkers.get(session.clientId)?.turn.exited === false) {
          offstageWorkers.delete(session.clientId);
        }
      } catch (error) {
        if (reservedClientId) clientIdsInFlight.delete(reservedClientId);
        throw error;
      }
      if (reservedClientId) clientIdsInFlight.delete(reservedClientId);
      if (session.clientId) {
        forgottenClientIds.delete(session.clientId);
        // A worker its orchestrator started stays that orchestrator's worker when it is resumed.
        if (restoredSessionSnapshots.get(session.clientId)?.startedByTool) toolStartedWorkers.add(session.clientId);
        // Its terminal may open before or after Alfred learns the orchestrator started it, so both mark it.
        if (toolStartedWorkers.has(session.clientId)) markToolWorker(session, options.agentEvents);
      }
      rememberSessionSnapshot(session);

      session.pty.onData((data) => {
        const now = Date.now();
        const activeAgentKind = updateForegroundAgentKind(session);
        probeForegroundAgent(session, options.inspectForegroundCommand ?? inspectForegroundCommand);
        const reports = readProgramStatus(session, data, options.agentEvents);
        readPasteMode(session, data);
        appendToBuffer(session, data);
        session.lastOutputAt = now;
        const activities = recordOutputActivity(session, data, now, screenIsHistory(session) ? "all" : "blockers");
        let agentSignal: TerminalAgentSignal | null | undefined;
        if (isCodexSession(session)) {
          const osc = parseOsc9(session.oscCarry, data);
          session.oscCarry = osc.carry;
          for (const message of osc.messages) {
            const update = signalFromOsc9(message);
            // A notification that repeats the hook's state is dropped: the hook's signal outlasts your typing.
            const repeatsHook = session.agentSignal?.source === "hook" && session.agentSignal.state === update?.state;
            if (update && !repeatsHook) {
              const applied = applyAgentSignal(session, update, "osc9", now);
              agentSignal = applied.signal;
              activities.push(...applied.activities);
              if (update.state === "your-turn") readAgentRecord(session);
            }
          }
        } else if (activeAgent(session) === "gemini") {
          for (const report of reports) {
            const applied = applyGeminiStatus(session, report, options.inspectGeminiConversation ?? openGeminiConversation, now);
            if (!applied) continue;
            agentSignal = applied.signal;
            activities.push(...applied.activities);
          }
        } else if (
          session.hooksLive
          && (session.agentSignal === undefined || (session.agentSignal.source === "hook" && session.agentSignal.state === "working"))
          && reports.some((report) => (report.state === "idle" || report.state === "done") && report.id === undefined)
        ) {
          // Esc, a rejected approval (your key already cleared its Needs you) or a local command end Claude's turn without
          // a Stop hook. Claude's "working" is not trusted back: it sends one while it waits with a shell in the background.
          // Worker turns stay on hooks.
          agentSignal = { state: "your-turn", source: "program-status", at: now };
          session.agentSignal = agentSignal;
          session.lastIdleSeq = ++turnSeq;
          session.questionOpen = false;
        }
        const shellBusy = updateShellBusy(session);
        if (effectivePrivacySettings.terminalScrollbackRetention === "off") {
          session.persistLaunchData = false;
          clearSessionReplayData(session);
        }
        rememberSessionSnapshot(session, true);
        sendToSessionWindow(session, terminalChannels.data, {
          id: session.id,
          ...(session.clientId === undefined ? {} : { clientId: session.clientId }),
          data,
          at: now,
          ...(activeAgentKind === undefined ? {} : { foregroundAgentKind: activeAgentKind }),
          activities,
          ...(agentSignal === undefined ? {} : { agentSignal }),
          ...(shellBusy === undefined ? {} : { shellBusy }),
        });
      });

      let reportPtyExit = () => {};
      const ptyExit = new Promise<void>((resolve) => {
        reportPtyExit = resolve;
      });
      pendingPtyExits.add(ptyExit);
      session.ptyExited = ptyExit;
      session.pty.onExit(({ exitCode: reportedCode, signal }) => {
        pendingPtyExits.delete(ptyExit);
        reportPtyExit();
        if (!sessions.has(session.id)) return;
        // node-pty reports a death by signal as code 0; the shell's 128 + signal keeps it Failed.
        const exitCode = signal && !session.stoppedByOrchestrator ? reportedCode || 128 + signal : reportedCode;
        const identity = {
          id: session.id,
          ...(session.clientId === undefined ? {} : { clientId: session.clientId }),
        };
        const reason = exitReason(exitCode, session.buffer);
        const payload: TerminalExitEvent = {
          ...identity,
          exitCode,
          ...(signal === undefined ? {} : { signal }),
          ...(reason ? { reason } : {}),
        };
        recordSessionActivity(session, {
          kind: "lifecycle",
          title: "Process exited",
          detail: sessionExitSentence(exitCode, reason),
        });
        rememberSessionSnapshot(session);
        const recentExit = {
          event: payload,
          ownerWindowId: session.ownerWindowId,
          snapshot: toSnapshot(session),
        };
        if (effectivePrivacySettings.terminalScrollbackRetention === "off") scrubExitedSnapshot(recentExit);
        rememberEndedWorker(session);
        recentTerminalExits.set(session.id, recentExit);
        while (recentTerminalExits.size > MAX_RECENT_TERMINAL_EXITS) {
          const oldestId = recentTerminalExits.keys().next().value;
          if (!oldestId) break;
          recentTerminalExits.delete(oldestId);
        }
        disposeSession(session.id);
        sendToSessionWindow(session, terminalChannels.exit, payload);
      });

      return toCreateResult(session);
    }),
  );

  trustedIpc.handle(terminalChannels.pasteContext, (event, request: TerminalPasteRequest): PreviewPasteOutcome => {
    if (typeof request?.text !== "string") return "unsafe";
    const session = getOwnedSession(event.sender, request.id);
    if (!session) return "ended";
    const now = pointTarget(session);
    if (now.folder !== request.folder) return "moved";
    if ((now.agentKind ?? session.agentKind) !== request.agentKind) return "ended";
    return pasteAtPrompt(session, request.text, false);
  });

  trustedIpc.on(terminalChannels.undoPaste, (event, request: { id: TerminalSessionId }) => {
    const session = getOwnedSession(event.sender, request?.id);
    if (!session?.undoablePaste || waitsForAnswer(session)) return;
    const agent = activeAgent(session);
    const key = agent === "codex" ? "\x1b[18~" : agent === "claude" || (!agent && shellAtPrompt(session)) ? "\x1f" : null;
    if (!key) return;
    session.undoablePaste = false;
    // The program may not have taken the key, so its prompt still counts as holding a draft.
    session.pty.write(key);
  });

  trustedIpc.on(terminalChannels.write, (event, request: TerminalWriteRequest) => {
    if (typeof request?.data !== "string") return;
    const session = getOwnedSession(event.sender, request.id);
    if (!session) return;
    const input = consumeAgentCommandInput(session.commandInput, request.data);
    session.commandInput = input.buffer;
    if (input.submitted) {
      session.submittedAgentKind = input.agentKind;
      if (input.line && shellAtPrompt(session) && !shellShowedLine(session.buffer, input.line)) {
        session.activityStream = { ...session.activityStream, echo: input.line };
      }
    }
    session.pty.write(request.data);
    // Moving the mouse over or clicking into a waiting Codex terminal sends mouse and focus reports; only your own
    // input answers it.
    if (!isTerminalReport(request.data)) {
      const hadDraft = session.typingDraft === true;
      session.typingDraft = leavesDraft(session, request.data);
      const wholePaste = request.data.startsWith("\x1b[200~") && request.data.indexOf("\x1b[201~") === request.data.length - 6;
      session.undoablePaste = wholePaste;
      const cleared = clearWaitingSignal(session);
      const answered = answerApproval(session);
      if (request.data === "\x1b" || request.data === "\x03") session.questionOpen = false;
      // Until Enter sends your first message, an agent waits for it, whatever it draws.
      // ponytail: Enter inside pasted text counts too.
      const sentEnter = request.data.replaceAll(NEW_LINE_KEY, "").includes("\r") && request.answersStartScreen !== true;
      // Neither agent sends an empty prompt, so a bare Enter, such as one pressed before the start screen is drawn, is no message.
      const submitted = !session.promptSubmitted && sentEnter && (hadDraft || !request.data.startsWith("\r"));
      if (submitted) session.promptSubmitted = true;
      // Without hooks, your Enter is the only sign a turn started; with them, an Enter that starts nothing must not count.
      const startedTurn = !session.hooksLive && isAgentSession(session) && sentEnter;
      if (startedTurn) {
        session.lastPromptSeq = ++turnSeq;
        session.lastPromptAt = Date.now();
      }
      if (cleared || startedTurn) notifyWorkers();
      if (cleared || answered || submitted) {
        sendSignalUpdate(session, {
          ...(cleared ? { agentSignal: null } : {}),
          ...(answered ? { activities: [answered] } : {}),
          ...(submitted ? { promptSubmitted: true } : {}),
        });
      }
    }
    scheduleShellBusySample(session);
  });

  trustedIpc.on(terminalChannels.resize, (event, request: TerminalResizeRequest) => {
    const session = getOwnedSession(event.sender, request.id);
    if (!session) return;
    const size = { cols: normalizeDimension(request.cols, 80), rows: normalizeDimension(request.rows, 24) };
    if (session.repaintResize) session.repaintResize.size = size;
    else resizePty(session, size.cols, size.rows);
  });

  trustedIpc.on(terminalChannels.kill, (event, request: TerminalKillRequest) => {
    if (getOwnedSession(event.sender, request.id)) {
      killSession(request.id, "close");
    }
  });

  trustedIpc.handle(terminalChannels.forget, async (event, request: TerminalForgetRequest): Promise<TerminalForgetResult> => {
    if (!request?.clientId?.trim()) {
      return { ok: false, error: "Session id is required." };
    }
    const reservedLaunchTicketId = restoredLaunchReservations.get(request.clientId);
    if (
      reservedLaunchTicketId
      && (launchTickets.get(reservedLaunchTicketId)?.expiresAt ?? 0) < Date.now()
    ) {
      restoredLaunchReservations.delete(request.clientId);
      launchTickets.delete(reservedLaunchTicketId);
    }
    if (
      clientIdsBeingForgotten.has(request.clientId)
      || clientIdsInFlight.has(request.clientId)
      || launchPreparationsInFlight.has(request.clientId)
      || restoredLaunchReservations.has(request.clientId)
    ) {
      return { ok: false, error: "Session lifecycle operation is already in progress." };
    }

    clientIdsBeingForgotten.add(request.clientId);
    let session: PersistedTerminalSessionSnapshot | undefined;
    try {
      await hydratePersistedTerminalSessions();
      const liveSession = findLiveSessionByClientId(request.clientId);
      if (liveSession) {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window || !canAttachToWindow(liveSession, window)) {
          return { ok: false, error: "Session not found." };
        }
        return { ok: false, error: "Close the live session before forgetting it." };
      }

      session = restoredSessionSnapshots.get(request.clientId);
      const window = BrowserWindow.fromWebContents(event.sender);
      const recentExit = [...recentTerminalExits.values()].find((exit) => exit.event.clientId === request.clientId);
      if (!session) {
        // A session whose start failed left nothing here, so there is nothing to forget.
        if (!recentExit) return { ok: true };
        if (!window || !canAttachOwnerToWindow(recentExit.ownerWindowId, window)) {
          return { ok: false, error: "Session not found." };
        }
      }

      forgetPersistedSession(request.clientId);
      releaseWorkers(request.clientId);
      await flushTerminalPersistence();
      for (const [id, exit] of recentTerminalExits) {
        if (exit.event.clientId === request.clientId) recentTerminalExits.delete(id);
      }
      return { ok: true };
    } catch (error: unknown) {
      const originalError = terminalErrorMessage(error);
      if (session) {
        forgottenClientIds.delete(request.clientId);
        restoredSessionSnapshots.set(request.clientId, session);
        try {
          await persistTerminalSnapshots();
        } catch {
          // The store retains this reconciled snapshot as its next retry intent.
        }
      }
      return { ok: false, error: originalError };
    } finally {
      clientIdsBeingForgotten.delete(request.clientId);
    }
  });

  trustedIpc.handle(terminalChannels.rename, async (event, request: TerminalRenameRequest): Promise<void> => {
    const title = normalizeSessionTitle(request.title);
    if (!title) {
      throw new Error("Session title is required.");
    }

    const window = BrowserWindow.fromWebContents(event.sender);
    const liveSession = [...sessions.values()].find(
      (session) => session.clientId === request.clientId && (!window || canAttachToWindow(session, window)),
    );

    const byYou = request.byYou === true ? { namedByYou: true as const } : {};
    if (liveSession) {
      liveSession.title = title;
      Object.assign(liveSession, byYou);
      rememberSessionSnapshot(liveSession);
      return;
    }

    const restoredSession = restoredSessionSnapshots.get(request.clientId);
    if (restoredSession) {
      restoredSessionSnapshots.set(request.clientId, { ...restoredSession, title, ...byYou });
      scheduleTerminalPersistence();
    }
  });
}

export function killAllTerminalSessions(): void {
  for (const id of sessions.keys()) {
    killSession(id, "quit");
  }
}

/** Resolves once every spawned PTY has reported its exit to JS, or after `timeoutMs`. */
export async function waitForTerminalExits(timeoutMs: number): Promise<void> {
  if (pendingPtyExits.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(pendingPtyExits),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
}

export async function flushTerminalPersistence(): Promise<void> {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }

  await persistTerminalSnapshots();
}

export function getTerminalSessionCount(): number {
  return sessions.size;
}

/** Whether Alfred writes terminal data to disk now; the agent event log follows the same setting. */
export function savesTerminalData(): boolean {
  return effectivePrivacySettings.terminalScrollbackRetention !== "off";
}

export function applyTerminalPrivacyPolicyInMemory(
  privacySettings: DesktopPrivacySettings,
  clearLaunchData = false,
  changed = new Set<string>(),
): number {
  effectivePrivacySettings = { ...privacySettings };
  const clearsLaunchData =
    clearLaunchData || privacySettings.terminalScrollbackRetention === "off";
  explicitPrivacyPolicy = {
    clearLaunchData: Boolean(explicitPrivacyPolicy?.clearLaunchData || clearsLaunchData),
    clearedSessions: Boolean(explicitPrivacyPolicy?.clearedSessions || clearLaunchData),
  };
  if (clearsLaunchData) {
    privacyClearGeneration += 1;
  }

  for (const [clientId, snapshot] of restoredSessionSnapshots) {
    // Clear removes asleep sessions; live ones are remembered again below, by identity only.
    const sanitized = clearLaunchData ? null : sanitizePersistedTerminalSession(snapshot, privacySettings);
    if (JSON.stringify(snapshot) !== JSON.stringify(sanitized)) changed.add(clientId);
    if (sanitized) restoredSessionSnapshots.set(clientId, sanitized);
    else restoredSessionSnapshots.delete(clientId);
  }

  if (clearsLaunchData) {
    disableLiveSessionPersistence(changed);
  }

  scheduleTerminalPersistence();
  return changed.size;
}

function sessionMetadata(
  id: TerminalSessionId,
  request: TerminalCreateRequest,
  cwd: string,
  shell: string,
  createdAt: number,
): TerminalCreateResult & { createdAt: number } {
  return {
    id,
    ...(request.clientId === undefined ? {} : { clientId: request.clientId }),
    title: normalizeSessionTitle(request.title ?? "") || defaultSessionTitle(request.source ?? "manual", shell),
    source: request.source ?? "manual",
    ...(request.agentKind === undefined ? {} : { agentKind: request.agentKind }),
    ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
    cwd,
    createdAt,
    shell,
    ...(request.command === undefined ? {} : { command: request.command }),
    ...(request.args === undefined ? {} : { args: request.args }),
    ...(request.resumeTarget === undefined ? {} : { resumeTarget: { ...request.resumeTarget } }),
    ...(parentClientId(request.parentClientId) ?? {}),
  };
}

// The renderer names the parent; keep it only when it is a plausible client id.
function parentClientId(value: unknown): { parentClientId: string } | undefined {
  const clientId = clientIdValue(value);
  return clientId === undefined ? undefined : { parentClientId: clientId };
}

function clientIdValue(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w.-]{1,128}$/.test(value) ? value : undefined;
}

function toCreateResult(session: TerminalSession): TerminalCreateResult {
  return {
    id: session.id,
    ...(session.clientId === undefined ? {} : { clientId: session.clientId }),
    title: session.title,
    source: session.source,
    ...(session.agentKind === undefined ? {} : { agentKind: session.agentKind }),
    ...(session.workspaceId === undefined ? {} : { workspaceId: session.workspaceId }),
    cwd: session.cwd,
    createdAt: session.createdAt,
    shell: session.shell,
    ...(session.command === undefined ? {} : { command: session.command }),
    ...(session.args === undefined ? {} : { args: session.args }),
    ...(session.resumeTarget === undefined ? {} : { resumeTarget: { ...session.resumeTarget } }),
    ...(session.parentClientId === undefined ? {} : { parentClientId: session.parentClientId }),
  };
}

function toSnapshot(session: TerminalSession): TerminalSessionSnapshot {
  const activeAgentKind = updateForegroundAgentKind(session);
  return {
    ...toCreateResult(session),
    buffer: session.buffer,
    ...(activeAgentKind === undefined ? {} : { foregroundAgentKind: activeAgentKind }),
    ...(session.agentSignal === undefined ? {} : { agentSignal: session.agentSignal }),
    ...(session.shellBusy === undefined ? {} : { shellBusy: session.shellBusy }),
    ...(session.foregroundCommand === undefined ? {} : { foregroundCommand: session.foregroundCommand }),
    ...(session.promptSubmitted ? { promptSubmitted: true } : {}),
    ...(session.activityEvents === undefined ? {} : { activityEvents: cloneActivityEvents(session.activityEvents) }),
    ...(session.lastActivityAt === undefined ? {} : { lastActivityAt: session.lastActivityAt }),
    ...(session.changeTally ? { changeStats: changeStats(session.changeTally), changedFiles: changedFiles(session.changeTally) } : {}),
    ...(session.workTree ? { workTree: { ...session.workTree } } : {}),
    ...(session.lastOutputAt === undefined ? {} : { lastOutputAt: session.lastOutputAt }),
    ...(session.namedByYou ? { namedByYou: true as const } : {}),
  };
}

function updateForegroundAgentKind(session: TerminalSession): TerminalForegroundAgentKind | undefined {
  try {
    const executable = path.basename(session.pty.process.trim().split(/\s+/, 1)[0] ?? "").toLowerCase();
    const shellExecutable = path.basename(session.shell).toLowerCase();
    if (/^codex(?:$|[-_])/.test(executable)) session.foregroundAgentKind = "codex";
    else if (/^claude(?:$|[-_])/.test(executable)) session.foregroundAgentKind = "claude";
    else if (executable === "agy") session.foregroundAgentKind = "gemini";
    else if (executable !== shellExecutable && session.submittedAgentKind) {
      session.foregroundAgentKind = session.submittedAgentKind;
    } else if (
      executable === shellExecutable
      && session.foregroundAgentKind !== undefined
    ) {
      session.foregroundAgentKind = undefined;
      session.submittedAgentKind = undefined;
    }
  } catch {
    // A PTY may disappear between output and process inspection.
  }
  return session.foregroundAgentKind;
}

/**
 * A command recalled with ↑ or completed with Tab never shows its name in what was typed, and Codex runs as "node":
 * ask the system once per foreground process what it runs.
 */
function probeForegroundAgent(
  session: TerminalSession,
  inspect: (shellPid: number) => Promise<string | undefined>,
): void {
  if (session.command !== undefined || session.foregroundAgentKind || process.platform === "win32") return;
  let executable: string;
  try {
    executable = path.basename(session.pty.process.trim().split(/\s+/, 1)[0] ?? "").toLowerCase();
  } catch {
    return;
  }
  if (executable === path.basename(session.shell).toLowerCase()) {
    session.probedProcess = undefined;
    return;
  }
  if (session.probedProcess === executable) return;
  session.probedProcess = executable;
  void inspect(session.pty.pid).then((command) => {
    const kind = agentKindFromCommand(command);
    if (!kind || !sessions.has(session.id) || session.probedProcess !== executable) return;
    // Held like a typed agent until the shell is back in the foreground.
    session.submittedAgentKind = kind;
    session.foregroundAgentKind = kind;
    sendSignalUpdate(session, {});
  }, () => {});
}

const execFileAsync = promisify(execFile);

/** macOS and Linux ps: the foreground process group of the shell's terminal, then its leader's command line. */
async function inspectForegroundCommand(shellPid: number): Promise<string | undefined> {
  const { stdout: group } = await execFileAsync("ps", ["-o", "tpgid=", "-p", String(shellPid)]);
  const leader = Number(group.trim());
  if (!Number.isInteger(leader) || leader <= 0) return undefined;
  const { stdout } = await execFileAsync("ps", ["-o", "args=", "-p", String(leader)]);
  return stdout.trim() || undefined;
}

const SCRIPT_INTERPRETER = /^(?:node|bun|deno|python[\d.]*)$/;

/** The program, or the script an interpreter runs; never a file the program was given ("vim codex-notes.md"). */
function agentKindFromCommand(command: string | undefined): TerminalForegroundAgentKind | undefined {
  const [program = "", script = ""] = (command ?? "").trim().split(/\s+/);
  const programName = path.basename(program).toLowerCase();
  for (const name of SCRIPT_INTERPRETER.test(programName) ? [path.basename(script).toLowerCase()] : [programName]) {
    if (/^codex(?:$|[-_.])/.test(name)) return "codex";
    if (/^claude(?:$|[-_.])/.test(name)) return "claude";
    if (name === "agy") return "gemini";
  }
  return undefined;
}

/** "pnpm dev" for "node /opt/homebrew/bin/pnpm dev": the program by its name, or the installed script an interpreter runs. */
function commandTitle(command: string): string {
  const [program = "", ...rest] = command.trim().split(/\s+/);
  const programName = path.basename(program);
  const script = rest[0] ?? "";
  // A script you named yourself ("node serve.js") stays as you typed it.
  return SCRIPT_INTERPRETER.test(programName.toLowerCase()) && path.isAbsolute(script)
    ? [path.basename(script), ...rest.slice(1)].join(" ")
    : [programName, ...rest].join(" ");
}

/** Names a shell after the program in its foreground once that program has held it for a while. */
function probeForegroundCommand(session: TerminalSession, foreground: string): void {
  session.commandProbeProcess = foreground;
  const current = () => sessions.get(session.id) === session && session.commandProbeProcess === foreground
    && !session.foregroundAgentKind;
  setTimeout(() => {
    if (!current()) return;
    void inspectShellForeground(session.pty.pid).then((command) => {
      if (!command || !current() || agentKindFromCommand(command)) return;
      // A title reaches more places than the terminal does (the planner's prompt among them), so secrets stay out.
      session.foregroundCommand = redactText(commandTitle(command));
      sendSignalUpdate(session, { foregroundCommand: session.foregroundCommand });
    }, () => {});
  }, foregroundCommandDelayMs).unref();
}

/** A plain terminal whose shell holds the foreground reads your input as its next command line. */
function shellAtPrompt(session: TerminalSession): boolean {
  if (session.command !== undefined || process.platform === "win32") return false;
  try {
    return isShellProcess(session.pty.process);
  } catch {
    return false; // The PTY may disappear between input and inspection.
  }
}

function consumeAgentCommandInput(buffer: string, data: string): {
  agentKind?: TerminalForegroundAgentKind | undefined;
  buffer: string;
  /** The command line Enter sent, as you typed it. */
  line?: string | undefined;
  submitted: boolean;
} {
  let nextBuffer = buffer;
  let agentKind: TerminalForegroundAgentKind | undefined;
  let line: string | undefined;
  let submitted = false;

  for (const character of data) {
    if (character === "\r" || character === "\n") {
      line = nextBuffer.trim();
      const command = line.split(/\s+/, 1)[0];
      agentKind = agentOfCommand(command);
      nextBuffer = "";
      submitted = true;
    } else if (character === "\x7f") {
      nextBuffer = nextBuffer.slice(0, -1);
    } else if (character === "\x15" || character === "\x03") {
      nextBuffer = "";
    } else if (character >= " ") {
      nextBuffer += character;
    }
  }

  return { agentKind, buffer: nextBuffer, line, submitted };
}

function appendToBuffer(session: TerminalSession, data: string): void {
  session.buffer += data;

  if (session.buffer.length > MAX_BUFFER_LENGTH) {
    session.buffer = terminalTail(session.buffer, MAX_BUFFER_LENGTH);
  }
}

function clearSessionReplayData(session: TerminalSession): void {
  session.buffer = "";
  delete session.activityEvents;
  delete session.lastActivityAt;
  delete session.lastOutputAt;
}

// Keeps only what the renderer needs to show that the process ended.
function scrubExitedSnapshot(exit: RecentTerminalExit): void {
  const { args: _args, activityEvents: _events, lastActivityAt: _activity, lastOutputAt: _output, ...rest } =
    exit.snapshot;
  exit.snapshot = { ...rest, buffer: "" };
}

function disableLiveSessionPersistence(changed?: Set<string>): void {
  for (const exit of recentTerminalExits.values()) scrubExitedSnapshot(exit);
  for (const session of sessions.values()) {
    if (!session.clientId) continue;
    session.persistLaunchData = false;
    clearSessionReplayData(session);
    rememberSessionSnapshot(session);
    changed?.add(session.clientId);
  }
}

async function hydratePersistedTerminalSessions(): Promise<void> {
  if (persistenceHydrated || !persistedStateStore) {
    return;
  }
  if (persistenceHydration) {
    return persistenceHydration;
  }

  const store = persistedStateStore;
  const generation = persistenceGeneration;
  const clearGeneration = privacyClearGeneration;
  const hydrationMutations = new Map(
    [...restoredSessionSnapshots.keys()].map(
      (clientId): [string, number] => [clientId, privacyClearGeneration],
    ),
  );
  persistenceHydrationMutations = hydrationMutations;
  const hydration = (async () => {
    const state = await store.getState();
    if (persistedStateStore !== store || persistenceGeneration !== generation) return;
    if (!explicitPrivacyPolicy) {
      const learnedRetentionOff =
        effectivePrivacySettings.terminalScrollbackRetention !== "off"
        && state.privacySettings.terminalScrollbackRetention === "off";
      effectivePrivacySettings = { ...state.privacySettings };
      if (learnedRetentionOff) {
        privacyClearGeneration += 1;
        disableLiveSessionPersistence();
      }
    }
    const clearLaunchData =
      explicitPrivacyPolicy?.clearLaunchData || privacyClearGeneration !== clearGeneration;
    const sanitizeHydratedSessions =
      clearLaunchData || effectivePrivacySettings.terminalScrollbackRetention === "off";

    const locallyRemembered = new Map(
      [...restoredSessionSnapshots].filter(([clientId]) => hydrationMutations.has(clientId)),
    );
    restoredSessionSnapshots.clear();
    for (const session of state.restoredTerminalSessions) {
      if (explicitPrivacyPolicy?.clearedSessions) break;
      if (forgottenClientIds.has(session.clientId) || locallyRemembered.has(session.clientId)) continue;
      const sanitized = sanitizeHydratedSessions
        ? sanitizePersistedTerminalSession(session, effectivePrivacySettings, clearLaunchData)
        : session;
      if (sanitized) restoredSessionSnapshots.set(session.clientId, clonePersistedSession(sanitized));
    }
    for (const [clientId, session] of locallyRemembered) {
      const crossedClear =
        (hydrationMutations.get(clientId) ?? clearGeneration) < privacyClearGeneration;
      const sanitizeLocalSession =
        crossedClear || effectivePrivacySettings.terminalScrollbackRetention === "off";
      const sanitized = sanitizeLocalSession
        ? sanitizePersistedTerminalSession(session, effectivePrivacySettings, crossedClear)
        : session;
      if (sanitized) restoredSessionSnapshots.set(clientId, sanitized);
    }
    await adoptAgentTitlesWhileAsleep();
    persistenceHydrated = true;
  })();
  persistenceHydration = hydration;
  try {
    await hydration;
  } finally {
    if (persistenceHydration === hydration) {
      persistenceHydration = null;
      persistenceHydrationMutations = null;
    }
  }
}

function rememberSessionSnapshot(session: TerminalSession, outputOnly = false): void {
  const snapshot = toPersistedSnapshot(session);
  if (!snapshot) return;
  if (forgottenClientIds.has(snapshot.clientId)) return;

  // An agent started in a shell shows first in its output, and the session resumes as that agent.
  const previous = restoredSessionSnapshots.get(snapshot.clientId);
  const sameAgent = previous?.agentKind === snapshot.agentKind && previous?.command === snapshot.command;
  persistenceHydrationMutations?.set(snapshot.clientId, privacyClearGeneration);
  restoredSessionSnapshots.set(snapshot.clientId, snapshot);
  scheduleTerminalPersistence(outputOnly && sameAgent);
}

function forgetPersistedSession(clientId: string): void {
  if (!clientId) return;
  persistenceHydrationMutations?.set(clientId, privacyClearGeneration);
  forgottenClientIds.add(clientId);
  restoredSessionSnapshots.delete(clientId);
}

function findLiveSessionByClientId(clientId: string): TerminalSession | undefined {
  return [...sessions.values()].find((session) => session.clientId === clientId);
}

function toPersistedSnapshot(session: TerminalSession): PersistedTerminalSessionSnapshot | null {
  if (!session.clientId) return null;
  const agentKind = session.agentKind ?? session.foregroundAgentKind;
  const command = session.command ?? (isCodingAgentKind(agentKind) ? AGENT_COMMANDS[agentKind] : agentKind);
  const args = session.args ?? (command ? [] : undefined);
  const snapshot: PersistedTerminalSessionSnapshot = {
    clientId: session.clientId,
    title: session.title,
    source: session.source,
    ...(agentKind === undefined ? {} : { agentKind }),
    ...(session.workspaceId === undefined ? {} : { workspaceId: session.workspaceId }),
    cwd: session.cwd,
    ...(session.workTree === undefined ? {} : { workTree: { ...session.workTree } }),
    createdAt: session.createdAt,
    ...(session.eventLogKey === undefined ? {} : { eventLogKey: session.eventLogKey }),
    shell: session.shell,
    ...(command === undefined ? {} : { command }),
    ...(args === undefined ? {} : { args: [...args] }),
    ...(session.resumeTarget === undefined ? {} : { resumeTarget: { ...session.resumeTarget } }),
    ...(session.parentClientId === undefined ? {} : { parentClientId: session.parentClientId }),
    ...(session.namedByYou ? { namedByYou: true as const } : {}),
    ...(session.clientId && toolStartedWorkers.has(session.clientId) ? { startedByTool: true as const } : {}),
    buffer: tailBuffer(session.buffer, MAX_PERSISTED_BUFFER_LENGTH),
    ...(session.activityEvents === undefined ? {} : { activityEvents: cloneActivityEvents(session.activityEvents) }),
    ...(session.lastActivityAt === undefined ? {} : { lastActivityAt: session.lastActivityAt }),
    ...(session.lastOutputAt === undefined ? {} : { lastOutputAt: session.lastOutputAt }),
  };
  return session.persistLaunchData ? snapshot : persistedSessionIdentity(snapshot);
}

function scheduleTerminalPersistence(outputOnly = false): void {
  if (!persistedStateStore) return;

  if (persistDebounceMs <= 0) {
    persistTerminalSnapshotsInBackground();
    return;
  }

  if (outputOnly) {
    if (!persistTimer) setPersistTimer(Date.now() + OUTPUT_PERSIST_WAIT_MS, OUTPUT_PERSIST_WAIT_MS);
    return;
  }

  if (persistTimer) clearTimeout(persistTimer);
  const deadline = Math.min(persistTimer ? persistDeadline : Infinity, Date.now() + PERSIST_MAX_WAIT_MS);
  setPersistTimer(deadline, Math.max(0, Math.min(persistDebounceMs, deadline - Date.now())));
}

function setPersistTimer(deadline: number, delayMs: number): void {
  persistDeadline = deadline;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistTerminalSnapshotsInBackground();
  }, delayMs);
}

function persistTerminalSnapshotsInBackground(): void {
  void persistTerminalSnapshots().catch((error: unknown) => {
    console.warn("Failed to persist terminal snapshots in background.", error);
  });
}

async function persistTerminalSnapshots(): Promise<void> {
  const store = persistedStateStore;
  if (!store) return;

  await hydratePersistedTerminalSessions();
  if (persistedStateStore !== store) return;

  await store.updateState((current) => {
    const restoredTerminalSessions = [...restoredSessionSnapshots.values()].map((session) =>
      sanitizePersistedTerminalSession(session, current.privacySettings));
    return {
      ...current,
      restoredTerminalSessions,
    };
  });
}

function clonePersistedSession(session: PersistedTerminalSessionSnapshot): PersistedTerminalSessionSnapshot {
  return {
    ...session,
    ...(session.args === undefined ? {} : { args: [...session.args] }),
    ...(session.workTree === undefined ? {} : { workTree: { ...session.workTree } }),
    ...(session.resumeTarget === undefined ? {} : { resumeTarget: { ...session.resumeTarget } }),
    ...(session.activityEvents === undefined ? {} : { activityEvents: cloneActivityEvents(session.activityEvents) }),
  };
}

/**
 * An agent's screen is redrawn, not appended to: scrolling back through its transcript, a resize or a resumed
 * conversation draws old tool lines again. Its history therefore comes from hooks once they report, and before
 * your first message nothing it draws is new. Shells, and agents without hooks after that, have only their screen.
 */
function screenIsHistory(session: TerminalSession): boolean {
  if (session.hooksLive) return false;
  return !isAgentSession(session) || session.promptSubmitted === true;
}

function recordOutputActivity(
  session: TerminalSession,
  data: string,
  now = Date.now(),
  // A blocker such as "Not logged in" comes through no hook, and it is why the session needs you.
  scope: "all" | "blockers" = "all",
): SessionActivityEvent[] {
  const result: TerminalOutputActivityChunkResult = classifyTerminalOutputChunk(session.activityStream, data);
  session.activityStream = result.state;
  return result.activities.flatMap((activity) => {
    if (scope === "blockers" && !runtimeBlockerReason(activity)) return [];
    const event = recordSessionActivity(session, activity, now);
    return event ? [event] : [];
  });
}

function recordSessionActivity(
  session: TerminalSession,
  activity: Parameters<typeof appendActivityEvent>[2],
  now = Date.now(),
): SessionActivityEvent | null {
  const previousEvents = session.activityEvents;
  const result = appendActivityEvent(previousEvents, session.clientId ?? session.id, activity, now);
  session.activityEvents = result.events;
  session.lastActivityAt = result.lastActivityAt;
  return result.events === previousEvents ? null : (result.events.at(-1) ?? null);
}

function cloneActivityEvents(events: SessionActivityEvent[]): SessionActivityEvent[] {
  return events.map((event) => ({
    ...event,
    ...(event.payload === undefined ? {} : { payload: { ...event.payload } }),
  }));
}

function tailBuffer(buffer: string, maxLength: number): string {
  return buffer.length > maxLength ? buffer.slice(-maxLength) : buffer;
}

function attachSessionWindow(session: TerminalSession, window: BrowserWindow): void {
  if (!window.isDestroyed()) {
    session.window = window;
    session.ownerWindowId = window.id;
  }
}

function getOwnedSession(sender: Electron.WebContents, sessionId: TerminalSessionId): TerminalSession | undefined {
  const window = BrowserWindow.fromWebContents(sender);
  const session = sessions.get(sessionId);

  if (!window || !session || !canAttachToWindow(session, window)) {
    return undefined;
  }

  attachSessionWindow(session, window);
  return session;
}

function canAttachToWindow(session: TerminalSession, window: BrowserWindow): boolean {
  return canAttachOwnerToWindow(session.ownerWindowId, window);
}

function canAttachOwnerToWindow(ownerWindowId: number, window: BrowserWindow): boolean {
  return ownerWindowId === window.id || !hasLiveWindow(ownerWindowId);
}

function hasLiveWindow(windowId: number): boolean {
  return BrowserWindow.getAllWindows().some((window) => window.id === windowId && !window.isDestroyed());
}

function sendToSessionWindow(session: TerminalSession, channel: string, payload: unknown): void {
  if (!session.window || session.window.isDestroyed() || !isTrustedIpcRecipient(session.window.webContents)) {
    return;
  }

  session.window.webContents.send(channel, payload);
}

function defaultSessionTitle(source: TerminalSessionSource, shell: string): string {
  return source === "alfred" ? shell : "Manual terminal";
}

function killSession(
  id: TerminalSessionId,
  reason: "close" | "quit",
): void {
  const session = sessions.get(id);

  if (!session) {
    return;
  }

  sessions.delete(id);
  unwatchTranscript(session);
  try {
    rememberEndedWorker(session);
    recordSessionActivity(session, reason === "close"
      ? {
          kind: "lifecycle",
          title: "Closed by user",
          detail: "This terminal was closed. Its recovery snapshot is still available.",
        }
      : {
          kind: "lifecycle",
          title: "Stopped on quit",
          detail: "Alfred stopped this terminal while quitting.",
        });
    rememberSessionSnapshot(session);
    // On quit its workers stay its own, for after the restart.
    if (reason === "close") releaseWorkers(session.clientId);
  } finally {
    session.pty.kill();
  }
}

/**
 * Closing an orchestrator ends its hold on its workers: they run on as sessions of their own, and a later session under
 * its id starts with none of them or their news.
 */
function releaseWorkers(parentClientId: string | undefined): void {
  if (!parentClientId) return;
  clearTimeout(wakeTimers.get(parentClientId));
  wakeTimers.delete(parentClientId);
  pendingWakes.delete(parentClientId);
  for (const [clientId, worker] of offstageWorkers) {
    if (worker.parentClientId === parentClientId) offstageWorkers.delete(clientId);
  }
  for (const session of sessions.values()) {
    if (session.parentClientId !== parentClientId) continue;
    delete session.parentClientId;
    rememberSessionSnapshot(session);
  }
  let releasedAsleep = false;
  for (const snapshot of restoredSessionSnapshots.values()) {
    if (snapshot.parentClientId !== parentClientId) continue;
    const { parentClientId: _parentClientId, ...released } = snapshot;
    persistenceHydrationMutations?.set(snapshot.clientId, privacyClearGeneration);
    restoredSessionSnapshots.set(snapshot.clientId, released);
    releasedAsleep = true;
  }
  if (releasedAsleep) scheduleTerminalPersistence();
  notifyWorkers();
}

function notifyWorkers(): void {
  for (const listener of [...workerListeners]) {
    try {
      listener();
    } catch (error) {
      console.warn("Failed to notify worker listener.", error);
    }
  }
}

function resizePty(session: TerminalSession, cols: number, rows: number): void {
  try {
    session.pty.resize(cols, rows);
  } catch (error) {
    // node-pty closes the fd before it reports exit, so a resize can land on a PTY that is already gone.
    if (!String(error).includes("EBADF")) throw error;
  }
}

/**
 * A reattached window replays only the tail of the output, and a program that paints only what changed (Claude Code,
 * Codex) keeps the rest of its old screen. One row less and back makes it paint the whole screen; the gap lets it read
 * the new size, since a program compares sizes and an instant round trip looks like none.
 */
function repaintForegroundProgram(session: TerminalSession): void {
  if (process.platform === "win32" || session.repaintResize) return;
  let foreground: string;
  try {
    foreground = session.pty.process;
  } catch {
    return;
  }
  const { cols, rows } = session.pty;
  if (isShellProcess(foreground) || rows < 2) return;
  const repaint: NonNullable<TerminalSession["repaintResize"]> = {};
  session.repaintResize = repaint;
  resizePty(session, cols, rows - 1);
  setTimeout(() => {
    if (session.repaintResize !== repaint) return;
    delete session.repaintResize;
    if (sessions.get(session.id) !== session) return;
    const size = repaint.size ?? { cols, rows };
    resizePty(session, size.cols, size.rows);
  }, REPAINT_RESIZE_GAP_MS);
}

/**
 * Claude Code asks whether the terminal speaks OSC 7501 and reports its status only after a yes; Codex reports
 * unasked. Every report an agent sends is recorded next to its own events.
 */
function readProgramStatus(session: TerminalSession, data: string, agentEvents: AgentEventLog | null | undefined): ProgramStatusReport[] {
  const osc = parseOsc("7501", session.programStatusCarry, data);
  session.programStatusCarry = osc.carry;
  const agent = activeAgent(session);
  const reports: ProgramStatusReport[] = [];
  for (const message of osc.messages) {
    if (message === "?") {
      session.pty.write("\x1b]7501;?\x1b\\");
      continue;
    }
    const report = parseProgramStatus(message);
    if (!report || !agent) continue;
    agentEvents?.programStatus({ id: session.id, clientId: session.eventLogKey }, agent, report);
    reports.push(report);
  }
  return reports;
}

// eslint-disable-next-line no-control-regex
const PASTE_MODE = /\x1b\[\?(?:\d+;)*2004(?:;\d+)*([hl])/g;
// eslint-disable-next-line no-control-regex
const UNFINISHED_MODE = /\x1b(?:\[(?:\?[\d;]{0,32})?)?$/;

function readPasteMode(session: TerminalSession, data: string): void {
  const text = session.pasteModeCarry + data;
  const last = [...text.matchAll(PASTE_MODE)].at(-1);
  if (last) session.bracketedPaste = last[1] === "h";
  session.pasteModeCarry = UNFINISHED_MODE.exec(text)?.[0] ?? "";
}

function isAgentSession(session: TerminalSession): boolean {
  return launchedAgent(session) !== undefined;
}

function workerRecord(session: TerminalSession, exited = false): WorkerRecord {
  return {
    clientId: session.clientId ?? session.id,
    title: session.title,
    agent: session.agentKind ?? session.command ?? "terminal",
    turn: {
      lastPrompt: session.lastPromptSeq ?? 0,
      lastTurnEnd: session.lastTurnEndSeq ?? 0,
      lastActivityAt: Math.max(session.agentSignal?.at ?? 0, session.lastOutputAt ?? 0, session.lastPromptAt ?? 0),
      waitingApproval: session.agentSignal?.state === "needs-you",
      questionOpen: session.questionOpen === true,
      exited,
    },
    lastAnswer: session.lastAnswer,
    activityEvents: session.activityEvents ?? [],
  };
}

function rememberEndedWorker(session: TerminalSession): void {
  if (!session.parentClientId || !session.clientId) return;
  offstageWorkers.delete(session.clientId);
  offstageWorkers.set(session.clientId, { ...workerRecord(session, true), parentClientId: session.parentClientId, since: Date.now() });
  while (offstageWorkers.size > MAX_OFFSTAGE_WORKERS) {
    const oldest = offstageWorkers.keys().next().value;
    if (oldest === undefined) break;
    offstageWorkers.delete(oldest);
  }
  if (!session.stoppedByOrchestrator) queueWake(session, true);
  notifyWorkers();
}

/** Keeps the news for the worker's orchestrator; a worker you started yourself is not its news. */
function queueWake(worker: TerminalSession, ended: boolean): void {
  if (!worker.clientId || !worker.parentClientId || !toolStartedWorkers.has(worker.clientId)) return;
  const news = pendingWakes.get(worker.parentClientId) ?? new Map<string, WorkerNews>();
  news.set(worker.clientId, { title: worker.title, ended });
  pendingWakes.set(worker.parentClientId, news);
  scheduleWake(worker.parentClientId);
}

function scheduleWake(parentClientId: string): void {
  clearTimeout(wakeTimers.get(parentClientId));
  wakeTimers.set(parentClientId, setTimeout(() => {
    wakeTimers.delete(parentClientId);
    deliverWake(parentClientId);
  }, WAKE_BATCH_MS).unref());
}

/**
 * Tells an orchestrator that waits for the user what its workers did, so it need not wait for them itself. Only when
 * its hooks say it waits for a message, and you have not started typing one: the news then waits for its next turn end.
 */
function deliverWake(parentClientId: string): void {
  const news = pendingWakes.get(parentClientId);
  if (!news?.size) return;
  const orchestrator = findLiveSessionByClientId(parentClientId);
  if (!orchestrator) {
    pendingWakes.delete(parentClientId);
    return;
  }
  const waitsForMessage = orchestrator.hooksLive && workerState(workerRecord(orchestrator).turn) === "your turn";
  if (!waitsForMessage || orchestrator.typingDraft) return;
  pendingWakes.delete(parentClientId);
  typeIntoAgent(orchestrator, alfredNotice(wakeText(news)));
}

/**
 * Which workers changed, never what they wrote: a worker's answer under Alfred's label would read as Alfred's own word,
 * so the orchestrator reads it with read_worker, as a tool result.
 */
function wakeText(news: Map<string, WorkerNews>): string {
  const items = [...news.entries()];
  const [onlyId, only] = items.length === 1 ? items[0]! : [];
  const head = only
    ? `your worker ${JSON.stringify(only.title)} (${onlyId}) ${only.ended ? "has ended" : "finished its turn"}.`
    : `${items.length} of your workers changed.`;
  const lines = items.length === 1
    ? []
    : items.map(([id, item]) => `- ${JSON.stringify(item.title)} (${id}) ${item.ended ? "ended" : "finished its turn"}.`);
  return [head, ...lines, "Read their answers with read_worker; send_to_worker gives a worker its next message."].join("\n");
}

function stopWorker(clientId: string): void {
  const session = findLiveSessionByClientId(clientId);
  if (!session) throw new WorkerToolError("The worker has already ended.");
  session.stoppedByOrchestrator = true;
  recordSessionActivity(session, {
    kind: "lifecycle",
    title: "Stopped by its orchestrator",
    detail: "Its orchestrator stopped this worker. Its files stay as they are.",
  });
  // The exit is reported like any other, so the window shows it ended.
  session.pty.kill();
}

function workersOf(parentClientId: string): WorkerRecord[] {
  const live = [...sessions.values()].filter((session) => session.clientId && session.parentClientId === parentClientId);
  const liveIds = new Set(live.map((session) => session.clientId));
  const now = Date.now();
  const offstage = [...offstageWorkers.values()].filter((worker) =>
    worker.parentClientId === parentClientId
    && !liveIds.has(worker.clientId)
    && (worker.turn.exited || now - worker.since < WORKER_START_GRACE_MS));
  return [
    ...live.map((session) => workerRecord(session)),
    ...offstage.map(({ parentClientId: _parent, since: _since, ...worker }) => worker),
  ];
}

/** Asks the orchestrator's window to add the worker under it; the window starts its terminal like any other. */
async function requestWorker(
  parentClientId: string,
  request: WorkerStartRequest,
  replies: Map<string, (reply: TerminalWorkerReply) => void>,
): Promise<{ clientId: string; title: string }> {
  const parent = findLiveSessionByClientId(parentClientId);
  if (!parent?.window || parent.window.isDestroyed()) {
    throw new WorkerToolError("Alfred has no open window for this session, so it cannot add a worker.");
  }
  const requestId = randomUUID();
  workerStartsInFlight += 1;
  const reply = await new Promise<TerminalWorkerReply>((resolve, reject) => {
    const timer = setTimeout(() => {
      replies.delete(requestId);
      reject(new WorkerToolError("Alfred's window did not answer in time. Check list_workers before starting another worker."));
    }, WORKER_REPLY_TIMEOUT_MS);
    replies.set(requestId, (answer) => {
      clearTimeout(timer);
      replies.delete(requestId);
      resolve(answer);
    });
    const payload: TerminalWorkerRequest = { requestId, parentClientId, ...request };
    sendToSessionWindow(parent, terminalChannels.workerRequest, payload);
  }).finally(() => {
    workerStartsInFlight -= 1;
  });
  if ("error" in reply) throw new WorkerToolError(typeof reply.error === "string" ? reply.error : "Alfred could not add the worker.");
  const clientId = clientIdValue(reply.clientId);
  if (!clientId || clientId === parentClientId) throw new WorkerToolError("Alfred could not add the worker.");
  const title = typeof reply.title === "string" && reply.title.trim() ? reply.title.trim() : clientId;
  toolStartedWorkers.add(clientId);
  offstageWorkers.set(clientId, {
    clientId,
    title,
    agent: request.agent,
    turn: { lastPrompt: 0, lastTurnEnd: 0, lastActivityAt: 0, waitingApproval: false, questionOpen: false, exited: false },
    activityEvents: [],
    parentClientId,
    since: Date.now(),
  });
  notifyWorkers();
  return { clientId, title };
}

function markToolWorker(session: TerminalSession, agentEvents: AgentEventLog | null | undefined): void {
  const agent = agentOfCommand(session.command);
  if (agent) agentEvents?.workerStarted({ id: session.id, clientId: session.eventLogKey }, agent);
}

/** Pastes text into an agent's terminal and presses Enter: an orchestrator's message to its worker, or Alfred's news. */
function typeIntoAgent(session: TerminalSession, message: string): void {
  // Only hooks say for sure that the agent waits for a message rather than shows an approval menu, where Enter would answer.
  if (!session.hooksLive) {
    throw new WorkerToolError(
      "Alfred cannot tell when this worker waits for a message, because it does not run Alfred's hooks. The user can trust them in its terminal (/hooks in Codex).",
    );
  }
  session.undoablePaste = false;
  session.pty.write(bracketedPaste(pasteText(message)));
  pasteSubmitsPending += 1;
  setTimeout(() => {
    pasteSubmitsPending -= 1;
    if (sessions.get(session.id) === session && !session.questionOpen) session.pty.write("\r");
  }, PASTE_SUBMIT_DELAY_MS).unref();
  session.lastPromptSeq = ++turnSeq;
  session.lastPromptAt = Date.now();
  session.typingDraft = false;
  if (!session.promptSubmitted) {
    session.promptSubmitted = true;
    sendSignalUpdate(session, { promptSubmitted: true });
  }
  notifyWorkers();
}

// The message is typed into another agent's terminal: no control sequence may end the paste early or press keys.
function pasteText(message: string): string {
  // eslint-disable-next-line no-control-regex
  return message.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function bracketedPaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

export type PointTarget = { folder: string; agentKind: TerminalForegroundAgentKind | undefined };

export function pointTargetFor(sender: Electron.WebContents, id: TerminalSessionId): PointTarget | undefined {
  const session = getOwnedSession(sender, id);
  return session && pointTarget(session);
}

function pointTarget(session: TerminalSession): PointTarget {
  const root = session.workTree?.root;
  const inRoot = root !== undefined && !path.relative(root, session.cwd).startsWith("..");
  return { folder: root === undefined || inRoot ? session.cwd : root, agentKind: updateForegroundAgentKind(session) };
}

/** Pastes a note pointed at in Preview at a terminal's prompt, for the user to send, unless it could do anything else there. */
export function pastePreviewNote(
  sender: Electron.WebContents,
  sessionId: TerminalSessionId,
  target: PointTarget | undefined,
  message: string,
): PreviewPasteOutcome {
  const session = getOwnedSession(sender, sessionId);
  if (!session || !target) return "ended";
  const now = pointTarget(session);
  // An agent started in a shell can quit to its prompt, where a note does not belong.
  if (!isAgentSession(session) && (!now.agentKind || now.agentKind !== target.agentKind)) return "ended";
  if (now.folder !== target.folder) return "moved";
  return pasteAtPrompt(session, message, true);
}

function waitsForAnswer(session: TerminalSession): boolean {
  return Boolean(session.questionOpen || pasteSubmitsPending > 0 || pendingRuntimeBlocker(session.activityEvents));
}

function pasteAtPrompt(session: TerminalSession, message: string, requireBrackets: boolean): PreviewPasteOutcome {
  // A worker's pending Enter would submit this paste too.
  if (waitsForAnswer(session)) return "waiting";
  const text = pasteText(message);
  if (!text || (!session.bracketedPaste && (requireBrackets || /[\n\t]/.test(text)))) return "unsafe";
  session.pty.write(session.bracketedPaste ? bracketedPaste(text) : text);
  session.undoablePaste = session.bracketedPaste;
  session.typingDraft = true;
  return "pasted";
}

/** The agent in this terminal: the one Alfred launched, or the one running in its shell. */
function activeAgent(session: TerminalSession): TerminalForegroundAgentKind | undefined {
  return agentOfCommand(session.command) ?? session.foregroundAgentKind;
}

function applyGeminiStatus(
  session: TerminalSession,
  report: ProgramStatusReport,
  inspectConversation: (pid: number) => Promise<string | undefined>,
  now: number,
): { activities: SessionActivityEvent[]; signal: TerminalAgentSignal | null } | undefined {
  // In a shell the reports stop when you quit agy, so only a session that is Gemini throughout counts on them.
  if (session.command !== undefined && !session.hooksLive) {
    session.hooksLive = true;
    if (session.workTree) sendSignalUpdate(session, { workTree: session.workTree });
  }
  // Until 1.5.15 the conversation's title came as the message of a working report.
  adoptReportedTitle(session, report.title ?? (report.state === "working" ? report.msg : undefined));
  if (report.state === "working" || report.state === "done") void adoptGeminiConversation(session, inspectConversation);
  const turnOpen = (session.lastPromptSeq ?? 0) > (session.lastTurnEndSeq ?? 0);
  const firstMessagePending = session.lastPromptSeq === undefined && session.args?.at(-2) === "-i";
  const update = signalFromGeminiStatus(report, { turnOpen, firstMessagePending });
  if (update === null) return undefined;
  // Back at its prompt after a turn it reported done: the answer stays.
  if (report.state === "idle" && session.agentSignal?.state === "your-turn") return undefined;
  if (update !== "settled") return applyAgentSignal(session, update, "program-status", now);
  if (session.agentSignal?.state !== "needs-you") return undefined;
  session.agentSignal = undefined;
  return { activities: [], signal: null };
}

/** /resume and /clear in Gemini move it to another conversation, so each turn asks again. */
async function adoptGeminiConversation(session: TerminalSession, inspect: (pid: number) => Promise<string | undefined>): Promise<void> {
  if (session.command === undefined) return;
  const resumeTarget = newConversation(session, await inspect(session.pty.pid).catch(() => undefined));
  if (!resumeTarget || sessions.get(session.id) !== session) return;
  session.resumeTarget = resumeTarget;
  sendSignalUpdate(session, { resumeTarget });
  rememberSessionSnapshot(session);
}

function adoptReportedTitle(session: TerminalSession, reported: string | undefined): void {
  const title = normalizeSessionTitle(redactText(reported ?? ""));
  if (!title || title === session.title || session.namedByYou || session.command === undefined) return;
  session.title = title;
  sendSignalUpdate(session, { agentTitle: title });
  rememberSessionSnapshot(session);
}

/** The worktree Gemini starts in: the one it already worked in, or a new one when the launch asks for it. */
async function geminiWorkTree(
  request: TerminalCreateRequest,
  cwd: string,
  previous: TerminalWorkTree | undefined,
  workTreesPath: string | undefined,
): Promise<TerminalWorkTree | undefined> {
  const kept = previous && await resolveWorkTree(previous.root);
  if (kept) return kept;
  if (previous) throw new Error(`This session's worktree is gone: ${previous.root}`);
  if (request.args?.[0] !== WORKTREE_FLAG) return undefined;
  if (!workTreesPath) throw new Error("Alfred has no folder for new worktrees.");
  return createGeminiWorkTree(cwd, workTreesPath);
}

/** The conversation an agent's hook names, when it is not the one this session already resumes. */
function newConversation(session: TerminalSession, conversationId: string | undefined): TerminalResumeTarget | undefined {
  const agentKind = agentOfCommand(session.command);
  if (!conversationId || !agentKind) return undefined;
  if (session.resumeTarget?.agentKind === agentKind && session.resumeTarget.sessionId === conversationId) return undefined;
  return { agentKind, sessionId: conversationId, source: "agent-hook" };
}

/** At a turn's end the agent's own record of the conversation is up to date. */
function readAgentRecord(session: TerminalSession): void {
  void adoptAgentTitle(session);
  void tallyAgentChanges(session).then(() => followWorkTree(session));
}

/**
 * The agent's edits show while it keeps working: Claude Code writes an edit to its transcript only after the hook
 * that reports it, so the transcript itself says when there is something new to read.
 */
function watchTranscript(session: TerminalSession): void {
  const transcriptPath = session.transcriptPath;
  if (!transcriptPath || session.transcriptWatcher?.path === transcriptPath) return;
  unwatchTranscript(session);
  try {
    const watcher = watch(transcriptPath, { persistent: false }, () => void tallyAgentChanges(session));
    // The agent moved or removed its transcript; its next hook names the new one, and a turn's end reads it anyway.
    watcher.on("error", () => unwatchTranscript(session));
    session.transcriptWatcher = { path: transcriptPath, watcher };
  } catch {
    // Not there yet: the turn's end reads it.
  }
}

function unwatchTranscript(session: TerminalSession): void {
  session.transcriptWatcher?.watcher.close();
  delete session.transcriptWatcher;
}

// A read asked for during another runs once more after it, so a turn's last edit is not left for the next turn.
const tallyAgentChanges = runAgainWhileBusy(async (session: TerminalSession): Promise<void> => {
  if (!session.transcriptPath) return;
  try {
    const { additions, deletions } = session.changeTally ?? { additions: 0, deletions: 0 };
    session.changeTally = await tallyTranscriptChanges(session.transcriptPath, session.changeTally);
    if (session.changeTally.additions !== additions || session.changeTally.deletions !== deletions) {
      sendSignalUpdate(session, { changeStats: changeStats(session.changeTally), changedFiles: changedFiles(session.changeTally) });
    }
  } catch {
    // The agent moved or removed its transcript; the row keeps what it last read.
  }
});

async function followWorkTree(session: TerminalSession): Promise<void> {
  const folder = session.changeTally && workingFolder(session.changeTally);
  if (!folder) return;
  const workTree = await resolveWorkTree(folder);
  if (workTree?.root === session.workTree?.root && workTree?.branch === session.workTree?.branch) return;
  if (workTree) session.workTree = workTree;
  else delete session.workTree;
  sendSignalUpdate(session, { workTree: workTree ?? null });
  rememberSessionSnapshot(session);
}

function changeStats({ additions, deletions }: ChangeTally): TerminalChangeStats {
  return { additions, deletions };
}

/** The agents name a conversation early in its first turn and on /rename, so a turn's end finds any new name. */
async function adoptAgentTitle(session: TerminalSession): Promise<void> {
  if (!session.resumeTarget || session.namedByYou) return;
  const title = await agentConversationTitle(session.resumeTarget, session.cwd, session.transcriptPath);
  if (!title || title === session.title || session.namedByYou || sessions.get(session.id) !== session) return;
  session.title = title;
  sendSignalUpdate(session, { agentTitle: title });
  rememberSessionSnapshot(session);
}

async function adoptAgentTitlesWhileAsleep(): Promise<void> {
  await Promise.all([...restoredSessionSnapshots.values()].map(async ({ clientId, cwd, resumeTarget, namedByYou }) => {
    if (!resumeTarget || namedByYou) return;
    const title = await agentConversationTitle(resumeTarget, cwd ?? "");
    const current = restoredSessionSnapshots.get(clientId);
    if (title && current && !current.namedByYou) restoredSessionSnapshots.set(clientId, { ...current, title });
  }));
}

function isCodexSession(session: TerminalSession): boolean {
  return session.command === "codex" || session.agentKind === "codex" || session.foregroundAgentKind === "codex";
}

function applyAgentSignal(
  session: TerminalSession,
  update: AgentSignalUpdate,
  source: TerminalAgentSignal["source"],
  now: number,
): { activities: SessionActivityEvent[]; signal: TerminalAgentSignal } {
  const signal: TerminalAgentSignal = {
    state: update.state,
    source,
    at: now,
    ...(update.detail === undefined ? {} : { detail: update.detail }),
  };
  session.agentSignal = signal;
  session.questionOpen = update.state === "needs-you";
  if (session.questionOpen) session.draftUnderQuestion = session.typingDraft;
  if (update.state === "working") session.lastPromptSeq = ++turnSeq;
  if (update.state === "your-turn") {
    session.lastTurnEndSeq = ++turnSeq;
    if (!update.resumed) {
      session.lastAnswer = update.answer ?? update.detail;
      queueWake(session, false);
    }
    // Its own turn just ended: news that waited for it can go now.
    if (session.clientId && pendingWakes.get(session.clientId)?.size) scheduleWake(session.clientId);
  }
  notifyWorkers();
  const activity = update.state === "needs-you"
    ? recordSessionActivity(session, {
        kind: "approval",
        title: "Waiting for approval",
        detail: update.detail ?? "Waiting for approval",
        payload: { type: "approval", prompt: update.detail ?? "Waiting for approval" },
      }, now)
    // The answer a turn ended with replaces the approval it asked for on the session's rail row.
    // ponytail: not for a Codex notification, whose turn-end preview would repeat the same answer next to it.
    : update.state === "your-turn" && source !== "osc9" && update.detail
      ? recordSessionActivity(session, { kind: "output", title: "Turn finished", detail: update.detail }, now)
      : null;
  const reported = update.activity ? recordSessionActivity(session, update.activity, now) : null;
  return { activities: [activity, reported].filter((event): event is SessionActivityEvent => event !== null), signal };
}

/** What Shift+Enter sends an agent: a new line in the message, not the Enter that sends it. */
const NEW_LINE_KEY = "\x1b\r";
/** Esc, Backspace, Shift+Tab, Down and Left. Up recalls a sent message, and Tab or Right takes a suggestion, so those add text. */
// eslint-disable-next-line no-control-regex
const ADDS_NO_TEXT = /^(?:\x1b|\x7f|\x1b\[Z|\x1b[[O][BD])$/;
/** What moves through a question's options, ticks them, or picks one by number. */
// eslint-disable-next-line no-control-regex
const QUESTION_KEY = /^(?:[\d \t]|\x1b[[O][A-D])$/;

/** Whether text of yours waits unsent at the agent's prompt once it reads this input. */
function leavesDraft(session: TerminalSession, data: string): boolean {
  const hadDraft = session.typingDraft === true;
  if (data === "\x03" || (data.endsWith("\r") && !data.endsWith(NEW_LINE_KEY))) {
    return session.questionOpen === true && session.draftUnderQuestion === true;
  }
  if (ADDS_NO_TEXT.test(data)) return hadDraft;
  // The first key may be a letter the question offers; after it, a letter starts a message or an answer in your own words.
  const answersQuestion = session.questionOpen
    && (QUESTION_KEY.test(data) || (session.agentSignal?.state === "needs-you" && data.length === 1));
  if (answersQuestion) return hadDraft;
  return true;
}

/** Your answer resolves an approval; a Codex notification also ends when you type. Claude's Stop stays until its next hook. */
function clearWaitingSignal(session: TerminalSession): boolean {
  const signal = session.agentSignal;
  if (!signal || (signal.state !== "needs-you" && signal.source !== "osc9")) return false;
  session.agentSignal = undefined;
  return true;
}

/**
 * Your input settles the prompt or runtime blocker the session last showed, so the quiet after it does not read as one
 * still waiting. Details leaves this event out, as it does every lifecycle event it does not name.
 */
function answerApproval(session: TerminalSession): SessionActivityEvent | null {
  const events = session.activityEvents;
  if (events?.at(-1)?.kind !== "approval" && !pendingRuntimeBlocker(events)) return null;
  return recordSessionActivity(session, { kind: "lifecycle", title: "Prompt answered", detail: "You answered in the terminal." });
}

function sendSignalUpdate(
  session: TerminalSession,
  update: {
    activities?: SessionActivityEvent[];
    agentSignal?: TerminalAgentSignal | null;
    shellBusy?: boolean;
    foregroundCommand?: string;
    promptSubmitted?: true;
    resumeTarget?: TerminalResumeTarget;
    agentTitle?: string;
    changeStats?: TerminalChangeStats;
    changedFiles?: TerminalFileChange[];
    workTree?: TerminalWorkTree | null;
  },
): void {
  sendToSessionWindow(session, terminalChannels.data, {
    id: session.id,
    ...(session.clientId === undefined ? {} : { clientId: session.clientId }),
    data: "",
    // The renderer reads a missing kind as "no agent here", as on output.
    ...(session.foregroundAgentKind === undefined ? {} : { foregroundAgentKind: session.foregroundAgentKind }),
    activities: update.activities ?? [],
    ...(update.agentSignal === undefined ? {} : { agentSignal: update.agentSignal }),
    ...(update.shellBusy === undefined ? {} : { shellBusy: update.shellBusy }),
    ...(update.foregroundCommand === undefined ? {} : { foregroundCommand: update.foregroundCommand }),
    ...(update.promptSubmitted ? { promptSubmitted: true } : {}),
    ...(update.resumeTarget ? { resumeTarget: update.resumeTarget } : {}),
    ...(update.agentTitle ? { agentTitle: update.agentTitle } : {}),
    ...(update.changeStats ? { changeStats: update.changeStats } : {}),
    ...(update.changedFiles ? { changedFiles: update.changedFiles } : {}),
    ...(update.workTree === undefined ? {} : { workTree: update.workTree }),
  });
}

/** Returns the new value only when it changed. Windows and agent sessions do not sample. */
function updateShellBusy(session: TerminalSession): boolean | undefined {
  if (isAgentSession(session) || process.platform === "win32") return undefined;
  try {
    const foreground = session.pty.process;
    const busy = !isShellProcess(foreground);
    // A plan command is its own title; only a shell gets named after what it runs.
    if (busy && session.command === undefined && foreground !== session.commandProbeProcess) probeForegroundCommand(session, foreground);
    // Back at the prompt the shell goes by its own name; the renderer reads that from shellBusy false.
    if (!busy) {
      session.foregroundCommand = undefined;
      session.commandProbeProcess = undefined;
    }
    if (busy === session.shellBusy) return undefined;
    session.shellBusy = busy;
    return busy;
  } catch {
    return undefined; // The PTY may disappear between input and inspection.
  }
}

function scheduleShellBusySample(session: TerminalSession): void {
  if (isAgentSession(session) || process.platform === "win32") return;
  setTimeout(() => {
    if (sessions.get(session.id) !== session) return;
    const shellBusy = updateShellBusy(session);
    if (shellBusy !== undefined) sendSignalUpdate(session, { shellBusy });
  }, 150).unref();
}

function disposeSession(id: TerminalSessionId): void {
  const session = sessions.get(id);

  if (!session) {
    return;
  }

  sessions.delete(id);
  unwatchTranscript(session);
}

async function loadNodePty(): Promise<NodePtyModule> {
  const nodePtyIndexPath = require.resolve("node-pty/lib/index.js");

  await ensureNodePtySpawnHelperExecutable(nodePtyIndexPath);

  const moduleUrl = pathToFileURL(nodePtyIndexPath).href;
  return import(moduleUrl) as Promise<NodePtyModule>;
}

async function ensureNodePtySpawnHelperExecutable(nodePtyIndexPath: string): Promise<void> {
  if (process.platform !== "darwin") {
    return;
  }

  const helperPath = path.resolve(
    path.dirname(nodePtyIndexPath),
    `../prebuilds/darwin-${process.arch}/spawn-helper`,
  );

  try {
    await chmod(helperPath, NODE_PTY_HELPER_MODE);
  } catch (error: unknown) {
    throw new Error(
      `Unable to prepare node-pty spawn helper at ${helperPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

function resolveCommand(request: TerminalCreateRequest): { command: string; args: string[] } {
  if (request.command) {
    return { command: request.command, args: request.args ?? [] };
  }
  return resolveShell();
}

function validateTerminalCreateRequest(request: TerminalCreateRequest): TerminalCreateRequest {
  if (!isRecord(request)) {
    throw new Error("Invalid terminal create request.");
  }

  const command = typeof request.command === "string" ? request.command.trim() : "";
  if (request.command !== undefined && !command) {
    throw new Error("Terminal command is required.");
  }
  if (request.args !== undefined && !Array.isArray(request.args)) {
    throw new Error("Terminal args must be an array.");
  }

  const args = request.args?.map((arg) => {
    if (typeof arg !== "string") {
      throw new Error("Terminal args must be strings.");
    }
    return arg;
  });

  const requestWithValidatedFields: TerminalCreateRequest = {
    ...request,
    ...(command ? { command } : {}),
    ...(args === undefined ? {} : { args }),
  };
  const normalizedRequest = command
    ? normalizeAgentCommand({ ...requestWithValidatedFields, command })
    : requestWithValidatedFields;

  if (normalizedRequest.command) {
    const safety = checkSafety(normalizedRequest.command, normalizedRequest.args ?? []);
    if (safety.unsafe) {
      throw new Error(`Terminal command blocked: ${safety.reason}.`);
    }
  }

  return normalizedRequest;
}

async function validateTerminalCommandApproval(
  request: TerminalCreateRequest,
  isStagedCommandAllowed: TerminalIpcOptions["isStagedCommandAllowed"],
  options: { allowPersistedRestoredLaunch?: boolean } = {},
): Promise<boolean> {
  if (!request.command) return false;

  if (isTrustedAgentLaunch(request)) return false;
  if (!isStagedCommandAllowed) return false;

  if (request.source === "alfred" && await isStagedCommandAllowed?.(request)) {
    return false;
  }
  if (options.allowPersistedRestoredLaunch && await isExactPersistedRestoredLaunch(request)) {
    return true;
  }

  throw new Error("Terminal command is not approved for launch.");
}

async function isExactPersistedRestoredLaunch(request: TerminalCreateRequest): Promise<boolean> {
  if (!request.command) return false;
  const snapshot = await matchingPersistedRestoredSnapshot(request);
  if (!snapshot || snapshot.command !== request.command) return false;

  const requestedArgs = request.args ?? [];
  const persistedArgs = snapshot.args ?? [];
  return requestedArgs.length === persistedArgs.length
    && requestedArgs.every((arg, index) => arg === persistedArgs[index]);
}

async function matchingPersistedRestoredSnapshot(
  request: TerminalCreateRequest,
): Promise<PersistedTerminalSessionSnapshot | null> {
  if (!request.clientId || !request.cwd) return null;
  await hydratePersistedTerminalSessions();
  if (findLiveSessionByClientId(request.clientId)) return null;

  const snapshot = restoredSessionSnapshots.get(request.clientId);
  if (!snapshot?.cwd || snapshot.source !== request.source) return null;
  if ((snapshot.workspaceId ?? "A") !== (request.workspaceId ?? "A")) return null;

  const [snapshotCwd, requestCwd] = await Promise.all([
    canonicalWorkspacePath(snapshot.cwd),
    canonicalWorkspacePath(request.cwd),
  ]);
  return snapshotCwd === requestCwd ? snapshot : null;
}

async function isExactPersistedRestoredCwd(request: TerminalCreateRequest): Promise<boolean> {
  const snapshot = await matchingPersistedRestoredSnapshot(request);
  if (!snapshot) return false;

  if (!request.command) {
    return !snapshot.command
      && request.agentKind === undefined
      && snapshot.agentKind === undefined
      && (request.args?.length ?? 0) === 0
      && request.resumeTarget === undefined;
  }

  const requestedArgs = request.args ?? [];
  const persistedArgs = snapshot.args ?? [];
  if (
    snapshot.command === request.command
    && requestedArgs.length === persistedArgs.length
    && requestedArgs.every((arg, index) => arg === persistedArgs[index])
  ) {
    return true;
  }

  if (snapshot.agentKind === "codex" && request.agentKind === "codex" && request.command === "codex") {
    if (snapshot.resumeTarget?.agentKind === "codex") {
      return request.resumeTarget?.agentKind === "codex"
        && request.resumeTarget.sessionId === snapshot.resumeTarget.sessionId
        && requestedArgs.length === 2
        && requestedArgs[0] === "resume"
        && requestedArgs[1] === snapshot.resumeTarget.sessionId;
    }
    return requestedArgs.length === 2 && requestedArgs[0] === "resume" && requestedArgs[1] === "--last";
  }

  if (snapshot.agentKind === "gemini" && request.agentKind === "gemini" && request.command === "agy") {
    const id = snapshot.resumeTarget?.sessionId;
    return requestedArgs.length === 1
      && request.resumeTarget?.sessionId === id
      && requestedArgs[0] === (id ? `--conversation=${id}` : "--continue");
  }

  if (snapshot.agentKind !== "claude" || request.agentKind !== "claude" || request.command !== "claude") return false;
  if (snapshot.resumeTarget?.agentKind === "claude") {
    return request.resumeTarget?.agentKind === "claude"
      && request.resumeTarget.sessionId === snapshot.resumeTarget.sessionId
      && requestedArgs.length === 2
      && requestedArgs[0] === "--resume"
      && requestedArgs[1] === snapshot.resumeTarget.sessionId;
  }
  return requestedArgs.length === 1 && requestedArgs[0] === "--continue";
}

/** Claude Code and Codex make the worktree themselves; for Gemini, Alfred does and keeps the flag from `agy`. */
const WORKTREE_FLAG = "--worktree";

function deepSeekEnv(command: string, args: readonly string[]): Record<string, string> | undefined {
  if (!isDeepSeekLaunch(command, args)) return undefined;
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) throw new Error("Set DEEPSEEK_API_KEY in repo .env to start DeepSeek sessions.");
  // Every model Claude Code picks on its own (plan mode, subagents, background calls) stays on DeepSeek's Flash.
  return {
    ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_DEFAULT_OPUS_MODEL: DEEPSEEK_MODEL,
    ANTHROPIC_DEFAULT_SONNET_MODEL: DEEPSEEK_MODEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "deepseek-flash",
    CLAUDE_CODE_SUBAGENT_MODEL: "deepseek-flash",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "786432",
  };
}

function isTrustedAgentLaunch(request: TerminalCreateRequest): boolean {
  return request.agentKind !== undefined && agentOfCommand(request.command) === request.agentKind;
}

async function resolveValidatedTerminalCwd(
  request: TerminalCreateRequest,
  options: Pick<TerminalIpcOptions, "allowedCwdRoots" | "scratchRootPath">,
): Promise<string> {
  const resolvedCwd = resolveTerminalCwd(request.cwd, options.scratchRootPath, request.workspaceId);
  const roots = options.allowedCwdRoots ? await options.allowedCwdRoots() : [];
  const canonicalCwd = await canonicalWorkspacePath(resolvedCwd);
  const allowed = await isAllowedWorkspacePath(canonicalCwd, roots);

  if (!allowed && !await isExactPersistedRestoredCwd(request)) {
    throw new Error("Terminal cwd is outside registered projects.");
  }

  return canonicalCwd;
}

function resolveShell(): { command: string; args: string[] } {
  if (process.platform === "win32") {
    return { command: process.env.COMSPEC ?? "powershell.exe", args: [] };
  }

  return { command: process.env.SHELL ?? "/bin/zsh", args: ["-l"] };
}

function requestRequiresLaunchTicket(request: TerminalCreateRequest): boolean {
  return Boolean(request.command);
}

function consumeLaunchTicket(
  request: TerminalCreateRequest,
  launchTickets: Map<string, LaunchTicket>,
  restoredLaunchReservations: Map<string, string>,
  options: Pick<TerminalIpcOptions, "scratchRootPath">,
): LaunchTicket {
  if (!request.launchTicketId) {
    throw new Error("Terminal launch ticket is required.");
  }

  const launchTicketId = request.launchTicketId;
  const ticket = launchTickets.get(launchTicketId);
  launchTickets.delete(request.launchTicketId);
  if (!ticket || ticket.expiresAt < Date.now()) {
    throw new Error("Terminal launch ticket is invalid or expired.");
  }

  if (ticket.fingerprint !== launchFingerprint(request, options)) {
    clearRestoredLaunchReservation(ticket, launchTicketId, restoredLaunchReservations);
    throw new Error("Terminal launch ticket does not match this request.");
  }

  if (ticket.restoredClientId) {
    const isCurrentReservation = restoredLaunchReservations.get(ticket.restoredClientId) === launchTicketId;
    if (!isCurrentReservation
      || findLiveSessionByClientId(ticket.restoredClientId)) {
      clearRestoredLaunchReservation(ticket, launchTicketId, restoredLaunchReservations);
      throw new Error("Terminal launch ticket is invalid or expired.");
    }
    restoredLaunchReservations.delete(ticket.restoredClientId);
  }
  return ticket;
}

function clearRestoredLaunchReservation(
  ticket: LaunchTicket,
  launchTicketId: string,
  restoredLaunchReservations: Map<string, string>,
): void {
  if (ticket.restoredClientId && restoredLaunchReservations.get(ticket.restoredClientId) === launchTicketId) {
    restoredLaunchReservations.delete(ticket.restoredClientId);
  }
}

function launchFingerprint(request: TerminalCreateRequest, options: Pick<TerminalIpcOptions, "scratchRootPath">): string {
  return JSON.stringify({
    agentKind: request.agentKind ?? null,
    args: request.args ?? [],
    clientId: request.clientId ?? null,
    command: request.command ?? null,
    cwd: resolveTerminalCwd(request.cwd, options.scratchRootPath, request.workspaceId),
    source: request.source ?? "manual",
    workspaceId: request.workspaceId ?? null,
  });
}

function resolveTerminalCwd(cwd: string | undefined, scratchRootPath?: string, workspaceId?: string): string {
  if (!cwd?.trim()) {
    return defaultScratchCwd(scratchRootPath, workspaceId);
  }

  return path.resolve(cwd);
}

function defaultScratchCwd(scratchRootPath?: string, workspaceId?: string): string {
  if (scratchRootPath?.trim()) {
    return scratchWorkspacePath(scratchRootPath, workspaceId);
  }

  const configured = process.env.ALFRED_DESKTOP_WORKSPACE_CWD?.trim();
  if (configured) return path.resolve(configured);

  const desktop = path.join(os.homedir(), "Desktop");
  return existsSync(desktop) ? desktop : os.homedir();
}

async function ensureScratchCwdExists(cwd: string, scratchRootPath?: string): Promise<void> {
  if (!scratchRootPath?.trim()) return;

  const resolvedScratchRoot = await canonicalWorkspacePath(scratchRootPath);
  const resolvedCwd = await canonicalWorkspacePath(cwd);
  const relative = path.relative(resolvedScratchRoot, resolvedCwd);
  if (resolvedCwd !== resolvedScratchRoot && (relative.startsWith("..") || path.isAbsolute(relative))) {
    return;
  }

  await mkdir(resolvedCwd, { recursive: true });
}

function normalizeDimension(value: number, fallback: number): number {
  return Number.isInteger(value) && value > 0 && value < 1000 ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function terminalErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  return String(error);
}
