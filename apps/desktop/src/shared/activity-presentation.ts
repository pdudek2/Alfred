import type { SessionActivityEvent } from "./session-activity.js";
import { MAX_AGENT_SIGNAL_DETAIL, type TerminalExitReason } from "./terminal-ipc.js";

export type ActivityPresentationLayer = "raw" | "signal" | "work";

export type PresentedActivity = {
  hiddenRawCount: number;
  rawEvents: SessionActivityEvent[];
  visibleEvents: SessionActivityEvent[];
};

const DEFAULT_VISIBLE_LIMIT = 8;

export function presentActivityEvents(
  events: SessionActivityEvent[],
  {
    hideWork = false,
    includeRaw = false,
    limit = DEFAULT_VISIBLE_LIMIT,
  }: {
    /** Routine work (reads, commands, tool calls) goes with the raw events, leaving the session's state changes. */
    hideWork?: boolean;
    includeRaw?: boolean;
    limit?: number;
  } = {},
): PresentedActivity {
  // Newest first; events of the same millisecond (a burst of hooks, one output chunk) keep their order, latest on top.
  const ordered = [...events].reverse().sort((left, right) => right.at - left.at);
  const hidden = (event: SessionActivityEvent) => {
    const layer = classifyActivityPresentationLayer(event);
    return layer === "raw" || (hideWork && layer === "work");
  };
  const rawEvents = ordered.filter(hidden);
  const sourceEvents = includeRaw ? ordered : ordered.filter((event) => !hidden(event));

  return {
    hiddenRawCount: includeRaw ? 0 : rawEvents.length,
    rawEvents,
    visibleEvents: withoutRepeatedPrompts(sourceEvents).slice(0, limit),
  };
}

// The same message sent again, with nothing shown between, is one ask; the first one stays.
function withoutRepeatedPrompts(events: SessionActivityEvent[]): SessionActivityEvent[] {
  return events.filter((event, index) => {
    const older = events[index + 1];
    return !(event.kind === "prompt" && older?.kind === "prompt" && older.title === event.title && older.detail === event.detail);
  });
}

export function classifyActivityPresentationLayer(event: SessionActivityEvent): ActivityPresentationLayer {
  if (isRawActivity(event)) return "raw";

  switch (event.kind) {
    case "approval":
    case "error":
    case "plan":
    case "prompt":
    case "warning":
      return "signal";
    // A change to a file is what the session did; reading one is how it got there.
    case "file":
      return event.payload?.type === "file" && event.payload.operation === "read" ? "work" : "signal";
    case "command":
    case "tool":
      return "work";
    case "output":
      return isUsefulOutput(event) ? "signal" : "raw";
    case "lifecycle":
      return isUsefulLifecycle(event) ? "signal" : "raw";
  }
}

function isRawActivity(event: SessionActivityEvent): boolean {
  const text = `${event.title} ${event.detail} ${payloadText(event)}`.toLowerCase();
  return [
    "sessionstart hook",
    "userpromptsubmit hook",
    "posttooluse hook",
    "pretooluse hook",
    "stop hook",
    "hook (completed)",
    "hook (failed)",
    "failed to parse plugin hooks config",
    "call purge mcp tool",
    "ctx_",
    "context-mode",
    "git diff --check",
    "git diff --name-status",
    "git diff --stat",
    "git status --short",
    "whitespace/error",
  ].some((pattern) => text.includes(pattern));
}

function isUsefulOutput(event: SessionActivityEvent): boolean {
  const text = `${event.title} ${event.detail}`.toLowerCase();
  if (text.includes("hello! i'm ready to assist")) return false;
  if (text.includes("ready in ")) return false;
  return text.length > 12;
}

function isUsefulLifecycle(event: SessionActivityEvent): boolean {
  const text = `${event.title} ${event.detail}`.toLowerCase();
  return (
    text.includes("approved for launch") ||
    text.includes("process exited") ||
    text.includes("transcript restored") ||
    text.includes("relaunching session") ||
    text.includes("resuming session") ||
    text.includes("session asleep") ||
    text.includes("restarting session") ||
    text.includes("stopped by its orchestrator")
  );
}

type FileOperation = Extract<NonNullable<SessionActivityEvent["payload"]>, { type: "file" }>["operation"];
type ApprovalAsk = { verb: string; object: string } | { question: string };

const FILE_VERBS: Record<FileOperation, string> = {
  created: "Created",
  deleted: "Deleted",
  edited: "Edited",
  read: "Read",
  renamed: "Renamed",
  updated: "Updated",
  wrote: "Wrote",
};

const CLAUDE_TOOL_VERBS: Record<string, string> = {
  Bash: "run",
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  WebFetch: "fetch",
  Write: "write",
};

// Claude tools that can ask for permission without a verb of their own above.
const OTHER_CLAUDE_TOOLS = new Set(["Agent", "Glob", "Grep", "Read", "Skill", "Task", "WebSearch"]);

/** One plain sentence per activity, as the v4 Details board writes them: "Edited session-status.ts", "Ran pnpm test". */
export function sessionExitSentence(exitCode: number, reason?: TerminalExitReason): string {
  if (reason === "folder-access") return "macOS does not let Alfred read this folder (Privacy & Security, Files and Folders)";
  return exitCode === 0 ? "Session ended" : `Failed with exit code ${exitCode}`;
}

/** Claude: "Can't read the current directory (EPERM)"; git: "Unable to read current working directory: Operation not permitted". */
const FOLDER_ACCESS_DENIED = /current (?:working )?directory[^\n]*(?:EPERM|Operation not permitted)/i;

/** A failed exit whose last output says macOS refused the session its folder. */
export function exitReason(exitCode: number, lastOutput: string): TerminalExitReason | undefined {
  return exitCode !== 0 && FOLDER_ACCESS_DENIED.test(lastOutput.slice(-4_000)) ? "folder-access" : undefined;
}

export function activitySentence(event: SessionActivityEvent): string {
  const payload = event.payload;
  switch (event.kind) {
    case "approval":
      return askedSentence(payload?.type === "approval" ? payload.prompt : event.detail);
    case "command": {
      const description = payload?.type === "command" ? payload.description?.trim() : undefined;
      if (description) return description;
      const command = payload?.type === "command" ? payload.command : event.detail;
      return command ? `Ran ${withoutOutputPlumbing(firstLine(command))}` : event.title;
    }
    case "file":
      return payload?.type === "file" ? `${FILE_VERBS[payload.operation]} ${fileName(payload.path)}` : event.detail || event.title;
    case "tool":
      return payload?.type === "tool" ? toolSentence(payload.name, payload.input) : event.title;
    // "Plan updated": the title reads as a sentence.
    case "plan":
      return event.title;
    // "You asked", or "Orchestrator asked" for a message an orchestrator sent through Alfred.
    case "prompt":
      return `${event.title || "You asked"}: ${event.detail}`;
    // Alfred writes these: the title names the step, the detail's first sentence says what happened.
    case "lifecycle":
      return event.detail.split(/(?<=\.)\s+/)[0] || event.title;
    // Errors, warnings and output are the agent's own line.
    case "error":
    case "warning":
    case "output":
      return event.detail || event.title;
  }
}

/** The prompt a waiting session asked, whatever activity was recorded after it. */
export function pendingApproval(events: SessionActivityEvent[] | undefined): SessionActivityEvent | undefined {
  return events?.slice().reverse().find((event) => event.kind === "approval");
}

export function approvalLabel(event: SessionActivityEvent): string {
  const prompt = event.payload?.type === "approval" ? event.payload.prompt : event.detail;
  const ask = readApproval(prompt);
  if ("question" in ask) return ask.question.endsWith("?") ? "Question" : "Approval";
  if (ask.verb === "edit" || ask.verb === "write") return "Edit file?";
  if (ask.verb !== "run") return "Approval";
  if (prompt.length >= MAX_AGENT_SIGNAL_DETAIL || /(?:\.\.\.|…)\s*$/.test(prompt)) return "Run command?";
  const singleCommand = !/[\n\r;&|<>$`]/.test(prompt);
  const tests = /^(?:(?:npm|yarn|pnpm)(?: --filter \S+)? (?:run )?test|(?:pnpm (?:--filter \S+ )?(?:exec )?|npx )?(?:vitest|jest)|pytest|cargo test|go test)(?:\s|$)/;
  return singleCommand && tests.test(ask.object) ? "Run tests?" : "Run command?";
}

/** Why a session waits, as Needs you and the session strip say it: "Wants to edit session-status.ts", or "Claude wants to …". */
export function waitingSentence(event: SessionActivityEvent, subject?: string): string {
  if (event.kind !== "approval") return activitySentence(event);
  const ask = readApproval(event.payload?.type === "approval" ? event.payload.prompt : event.detail);
  // A question needs no verb of its own: "Implement this plan?", or "Codex asks: Implement this plan?".
  if ("question" in ask) return subject ? `${subject} asks: ${ask.question}` : ask.question;
  return `${subject ? `${subject} wants` : "Wants"} to ${ask.verb} ${ask.object}`;
}

function askedSentence(prompt: string): string {
  const ask = readApproval(prompt);
  return "question" in ask ? `Asked: ${ask.question}` : `Asked to ${ask.verb} ${ask.object}`;
}

/**
 * What an approval asks for, read from the agent's own words: Codex's notification ("Approval requested: <command>",
 * "Codex wants to edit <file>", "Plan mode prompt: <question>") or Claude's hook detail ("<tool>: <target>").
 * Anything else is the question as the terminal printed it.
 */
function readApproval(prompt: string): ApprovalAsk {
  const text = prompt.trim();
  const [, command] = /^approval requested:\s*([\s\S]+)$/i.exec(text) ?? [];
  if (command) return { verb: "run", object: firstLine(command) };
  const [, server] = /^approval requested by\s+(.+)$/i.exec(text) ?? [];
  if (server) return { verb: "use", object: server };
  const [, edited] = /^codex wants to edit\s+(.+)$/i.exec(text) ?? [];
  if (edited) return { verb: "edit", object: fileName(edited) };
  const [, planQuestion] = /^plan mode prompt:\s*(.+)$/i.exec(text) ?? [];
  if (planQuestion) return { question: planQuestion };

  const [, tool = "", target = ""] = /^([A-Za-z][\w-]*):\s*([\s\S]+)$/.exec(text) ?? [];
  if (tool === "ExitPlanMode") return { verb: "start on", object: "the plan" };
  const verb = CLAUDE_TOOL_VERBS[tool];
  if (verb && target !== "waiting for approval") {
    return { verb, object: verb === "edit" || verb === "write" ? fileName(target) : firstLine(target) };
  }
  const [, mcpServer, mcpTool] = /^mcp__(.+?)__(.+)$/.exec(tool) ?? [];
  if (mcpServer && mcpTool) return { verb: "use", object: `${mcpTool} from ${mcpServer}` };
  if (verb || OTHER_CLAUDE_TOOLS.has(tool)) return { verb: "use", object: tool };
  return { question: text };
}

// Alfred's own worker tools read as steps of the orchestration; the input names the worker.
const WORKER_TOOL_SENTENCES: Readonly<Record<string, (worker: string) => string>> = {
  list_workers: () => "Listed workers",
  read_worker: (worker) => `Read ${worker}`,
  wait_for_worker: (worker) => `Waited for ${worker}`,
  send_to_worker: (worker) => `Sent ${worker} a message`,
  stop_worker: (worker) => `Stopped ${worker}`,
};

// An MCP tool is named mcp__<server>__<tool>.
function toolSentence(name: string, input: string): string {
  const [, server, tool = ""] = /^mcp__(.+?)__(.+)$/.exec(name) ?? [];
  if (server === "alfred" && tool === "start_worker") return input ? `Started worker: ${input}` : "Started a worker";
  const workerSentence = server === "alfred" ? WORKER_TOOL_SENTENCES[tool] : undefined;
  if (workerSentence) return workerSentence(input ? `worker ${input}` : "a worker");
  const label = server ? `${tool} from ${server}` : name;
  return input ? `Used ${label} (${input})` : `Used ${label}`;
}

function fileName(path: string): string {
  return path.trim().split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

// `2>&1`, `| tail -40`, `| head -n 5` at the end only trim what the agent reads back; the command is what came before.
const OUTPUT_PLUMBING = /(?:\s+2>&1|\s*\|\s*(?:head|tail)\s+(?:-n\s*)?-?\d+)+$/;

function withoutOutputPlumbing(command: string): string {
  return command.replace(OUTPUT_PLUMBING, "") || command;
}

function firstLine(text: string): string {
  return text.trim().split("\n", 1)[0]?.trim() || text;
}

function payloadText(event: SessionActivityEvent): string {
  if (!event.payload) return "";
  switch (event.payload.type) {
    case "approval":
      return event.payload.prompt;
    case "command":
      return event.payload.command;
    case "error":
      return event.payload.message;
    case "file":
      return event.payload.path;
    case "plan":
      return event.payload.summary;
    case "tool":
      return `${event.payload.name} ${event.payload.input}`;
    case "warning":
      return event.payload.message;
  }
}
