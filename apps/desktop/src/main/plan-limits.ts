import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { LimitsProvider, PlanLimit, PlanLimits } from "../shared/analytics-ipc.js";

const execFileAsync = promisify(execFile);
const READ_TIMEOUT_MS = 20_000;
/** Opening Analytics again soon shows the last reading instead of starting the CLIs again. */
const FRESH_MS = 60_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type Run = { env: NodeJS.ProcessEnv; cwd: string; signal: AbortSignal };

/**
 * What each plan has left, as its own CLI reports it. None of these calls reaches a model, and the CLI signs itself in:
 * Alfred never reads a login. A missing CLI or shutdown leaves no reading.
 */
const READERS: Record<LimitsProvider, (run: Run) => Promise<PlanLimits>> = {
  claude: async (run) => {
    // Without settings and MCP servers your hooks do not run for a reading.
    const report = await ask(
      "claude",
      ["-p", "/usage", "--output-format", "json", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config"],
      run,
    );
    return { limits: claudeLimits(String((JSON.parse(report) as { result?: unknown }).result ?? ""), new Date()) };
  },
  codex: async (run) => codexLimits(await codexRateLimits(run)),
  gemini: async (run) => ({ limits: geminiLimits(JSON.parse(await ask("agy", ["-p", "/usage", "--output-format", "json"], run))) }),
};

async function ask(command: string, args: string[], run: Run): Promise<string> {
  const running = execFileAsync(command, args, { ...run, timeout: READ_TIMEOUT_MS });
  // Claude Code waits three seconds for a prompt on an open stdin.
  running.child.stdin?.end();
  return (await running).stdout;
}

export function createPlanLimitsReader(run: Run, now: () => number = Date.now) {
  const readings = new Map<LimitsProvider, { at: number; reading: Promise<PlanLimits | null> }>();
  return (provider: LimitsProvider): Promise<PlanLimits | null> => {
    if (run.signal.aborted) return Promise.resolve(null);
    const last = readings.get(provider);
    if (last && now() - last.at < FRESH_MS) return last.reading;
    const reading = READERS[provider](run).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || (run.signal.aborted && code === "ABORT_ERR")) return null;
      readings.delete(provider);
      throw error;
    });
    readings.set(provider, { at: now(), reading });
    return reading;
  };
}

/** "Current session: 15% used · 1h 46m of 5h · resets Dec 19 at 8pm (Europe/Warsaw)" */
export function claudeLimits(text: string, now: Date): PlanLimit[] {
  return [...text.matchAll(/^Current (session|week)(?: \(([^)]+)\))?: (\d+(?:\.\d+)?)% used(.*)$/gm)].map(([, window, scope, used, rest]) => ({
    label: window === "session" ? "5 hours" : scope && scope !== "all models" ? `Week, ${scope}` : "Week",
    usedPercent: Number(used),
    resetsAt: claudeReset(/resets (.+?)(?: \(|$)/.exec(rest!)?.[1], now),
  }));
}

/** "Dec 19 at 8pm", or "8:30pm" for today, in the Mac's own time zone. */
function claudeReset(text: string | undefined, now: Date): number | null {
  const match = /^(?:([A-Z][a-z]{2}) (\d{1,2}) at )?(\d{1,2})(?::(\d{2}))?(am|pm)$/.exec(text ?? "");
  if (!match) return null;
  const [, month, day, hour, minute, half] = match;
  const hours = (Number(hour) % 12) + (half === "pm" ? 12 : 0);
  const at = new Date(now.getFullYear(), month ? MONTHS.indexOf(month) : now.getMonth(), day ? Number(day) : now.getDate(), hours, Number(minute ?? 0));
  if (at.getTime() < now.getTime() - 60_000) {
    if (month) at.setFullYear(at.getFullYear() + 1);
    else at.setDate(at.getDate() + 1);
  }
  return at.getTime();
}

export function codexLimits(result: unknown): PlanLimits {
  const { rateLimits, rateLimitResetCredits } = (result ?? {}) as {
    rateLimits?: Record<string, { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null>;
    rateLimitResetCredits?: { availableCount?: unknown } | null;
  };
  const limits = [rateLimits?.primary, rateLimits?.secondary].flatMap((window) =>
    typeof window?.usedPercent === "number" && typeof window.windowDurationMins === "number"
      ? [{
          label: windowLabel(window.windowDurationMins),
          usedPercent: window.usedPercent,
          resetsAt: typeof window.resetsAt === "number" ? window.resetsAt * 1000 : null,
        }]
      : []);
  const freeResets = rateLimitResetCredits?.availableCount;
  return { limits, ...(typeof freeResets === "number" && freeResets > 0 ? { freeResets } : {}) };
}

function windowLabel(minutes: number): string {
  if (minutes === 7 * 24 * 60) return "Week";
  const days = minutes / (24 * 60);
  return Number.isInteger(days) ? `${days} days` : `${Math.round(minutes / 60)} hours`;
}

/** agy also sells Claude and GPT models under limits of their own; only Gemini's are its plan here. */
export function geminiLimits(report: unknown): PlanLimit[] {
  const groups = (report as { command?: { data?: { groups?: Array<{ buckets?: Array<Record<string, unknown>> }> } } } | null)?.command?.data?.groups;
  const buckets = (groups ?? []).flatMap((group) => group.buckets ?? []);
  return [["gemini-5h", "5 hours"], ["gemini-weekly", "Week"]].flatMap(([id, label]) => {
    const bucket = buckets.find((candidate) => candidate.id === id);
    if (typeof bucket?.remaining_fraction !== "number") return [];
    const resetsAt = Date.parse(String(bucket.reset_time));
    return [{ label: label!, usedPercent: Math.round((1 - bucket.remaining_fraction) * 100), resetsAt: resetsAt > 0 ? resetsAt : null }];
  });
}

/** Codex tells its limits only over its app server, JSON lines on stdio. */
function codexRateLimits(run: Run): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const server = spawn("codex", ["app-server"], { ...run, stdio: ["pipe", "pipe", "ignore"], timeout: READ_TIMEOUT_MS });
    const send = (message: Record<string, unknown>) => server.stdin.write(`${JSON.stringify(message)}\n`);
    server.on("error", reject);
    server.stdin.on("error", reject);
    server.on("close", () => reject(new Error("Codex ended without its limits.")));
    createInterface({ input: server.stdout }).on("line", (line) => {
      let reply: { id?: unknown; result?: unknown; error?: { message?: string } };
      try {
        reply = JSON.parse(line) as typeof reply;
      } catch {
        return;
      }
      if (reply.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      } else if (reply.id === 2) {
        if (reply.error) reject(new Error(reply.error.message ?? "Codex refused its limits."));
        else resolve(reply.result);
        server.kill();
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "alfred", version: "1.0.0" } } });
  });
}
