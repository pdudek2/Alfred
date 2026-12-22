export type AnalyticsPeriod = "7d" | "30d" | "all";

/** With a project, only the sessions known to be its own count. */
export type AnalyticsRequest = { period: AnalyticsPeriod; timeZone: string; projectId?: string };

export type AnalyticsDayRequest = { day: string; timeZone: string; projectId?: string };

export type AnalyticsTokens = { input: number; cacheWrite: number; cacheRead: number; output: number };

export type AnalyticsModel = {
  agent: "claude" | "codex";
  model: string;
  sessions: number;
  /** null: no API price on record (Codex, or a request through another provider). */
  costUsd: number | null;
  tokens: AnalyticsTokens;
  /** Some of its token counts were not recorded. */
  tokensPartial: boolean;
};

export type AnalyticsDay = { day: string; costUsd: Record<string, number>; tokens: Record<string, number> };

export type AnalyticsSummary = {
  recording: boolean;
  /** Sessions a project filter left out because the log does not say whose they are; 0 without a filter. */
  unlinkedSessions: number;
  unlinkedEvents: number;
  /** Local days in range, oldest first (YYYY-MM-DD). */
  days: AnalyticsDay[];
  sessions: number;
  costUsd: number;
  models: AnalyticsModel[];
  cost: { mainUsd: number; subagentsUsd: number; subagentRuns: number };
  waiting: { answered: number; away: number; medianSec: number | null; p90Sec: number | null; totalSec: number; bins: number[] };
  working: {
    turns: number;
    agentSec: number;
    medianTurnSec: number | null;
    p90TurnSec: number | null;
    longestTurnSec: number | null;
    /** Minutes with one, two, and three or more sessions working. */
    minutesAtOnce: [number, number, number];
  };
  /** Your messages by weekday (Monday first) and hour. */
  messages: { total: number; byWeekdayHour: number[][] };
  shell: { calls: number; failed: number; programs: Array<{ name: string; count: number }> };
  behaviour: {
    outputTokensPerSec: Array<{ model: string; value: number }>;
    firstTokenMs: number | null;
    compactions: number;
    rateLimited: number;
  };
};

/** A session you can open that did something on the day, with that day's share of its cost. */
export type AnalyticsDaySession = {
  clientId: string;
  title: string;
  projectId?: string;
  costUsd: number;
  models: AnalyticsModel[];
};

export type AnalyticsDaySessions = {
  /** Every session counted that day; more than `sessions` holds when some can no longer be opened. */
  counted: number;
  unlinkedSessions: number;
  unlinkedEvents: number;
  /** Dearest first. */
  sessions: AnalyticsDaySession[];
};

export const LIMITS_PROVIDERS = ["claude", "codex", "gemini"] as const;
export type LimitsProvider = (typeof LIMITS_PROVIDERS)[number];
export type PlanLimit = { label: string; usedPercent: number; resetsAt: number | null };
/** Empty limits: the CLI is signed in without a plan, such as with an API key. */
export type PlanLimits = { limits: PlanLimit[]; freeResets?: number };

/** Upper bounds of the Waiting on you bins, in seconds; the last bin is open. */
export const WAITING_BINS_SEC = [30, 60, 180, 600, 1800] as const;

export const analyticsChannels = {
  planLimits: "alfred:analytics:plan-limits",
  summary: "alfred:analytics:summary",
  daySessions: "alfred:analytics:day-sessions",
} as const;

export type AnalyticsChannels = typeof analyticsChannels;

export type AnalyticsApi = {
  /** What the provider's own CLI says of your plan; null when that CLI is not installed. */
  planLimits(provider: LimitsProvider): Promise<PlanLimits | null>;
  summary(request: AnalyticsRequest): Promise<AnalyticsSummary>;
  daySessions(request: AnalyticsDayRequest): Promise<AnalyticsDaySessions>;
};
