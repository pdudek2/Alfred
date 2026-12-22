import { trustedIpc } from "./trusted-ipc.js";
import { readAgentEventLines, sessionLinks, sessionsOfDay, summarizeProject } from "./agent-analytics.js";
import type { PersistedTerminalSessionSnapshot } from "../shared/terminal-ipc.js";
import {
  analyticsChannels,
  LIMITS_PROVIDERS,
  type AnalyticsDaySessions,
  type AnalyticsPeriod,
  type AnalyticsSummary,
  type LimitsProvider,
  type PlanLimits,
} from "../shared/analytics-ipc.js";

type AnalyticsIpcOptions = {
  dir: string;
  isRecording: () => boolean;
  now?: () => number;
  savedSessions: () => Promise<PersistedTerminalSessionSnapshot[]>;
  readPlanLimits: (provider: LimitsProvider) => Promise<PlanLimits | null>;
};

const PERIODS: ReadonlySet<string> = new Set<AnalyticsPeriod>(["7d", "30d", "all"]);

export function registerAnalyticsIpc(options: AnalyticsIpcOptions): void {
  const now = () => options.now?.() ?? Date.now();
  const links = async () => sessionLinks(await options.savedSessions());

  trustedIpc.handle(analyticsChannels.planLimits, (_event, provider: unknown): Promise<PlanLimits | null> => {
    const known = LIMITS_PROVIDERS.find((candidate) => candidate === provider);
    if (!known) throw new Error("Invalid analytics request.");
    return options.readPlanLimits(known);
  });
  trustedIpc.handle(analyticsChannels.summary, async (_event, request: unknown): Promise<AnalyticsSummary> => {
    const { period, projectId, timeZone } = (request ?? {}) as { period?: unknown; projectId?: unknown; timeZone?: unknown };
    if (typeof period !== "string" || !PERIODS.has(period) || !isProjectId(projectId)) throw new Error("Invalid analytics request.");
    const at = now();
    const zone = knownTimeZone(timeZone);
    return summarizeProject(await readAgentEventLines(options.dir, period as AnalyticsPeriod, at, zone), {
      links: await links(),
      now: at,
      period: period as AnalyticsPeriod,
      projectId,
      recording: options.isRecording(),
      timeZone: zone,
    });
  });

  trustedIpc.handle(analyticsChannels.daySessions, async (_event, request: unknown): Promise<AnalyticsDaySessions> => {
    const { day, projectId, timeZone } = (request ?? {}) as { day?: unknown; projectId?: unknown; timeZone?: unknown };
    if (!isDay(day) || !isProjectId(projectId)) throw new Error("Invalid analytics request.");
    const at = now();
    const zone = knownTimeZone(timeZone);
    return sessionsOfDay(await readAgentEventLines(options.dir, { day }, at, zone), {
      day,
      links: await links(),
      now: at,
      projectId,
      timeZone: zone,
    });
  });
}

function isProjectId(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
}

function knownTimeZone(value: unknown): string {
  if (typeof value !== "string") return "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    return "UTC";
  }
}
