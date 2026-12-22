import { ArrowLeft } from "lucide-react";
import { type Dispatch, type ReactNode, type SetStateAction, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AGENT_LABELS } from "../../shared/agent-command";
import {
  LIMITS_PROVIDERS,
  type AnalyticsApi,
  type AnalyticsDaySessions,
  type AnalyticsModel,
  type AnalyticsPeriod,
  type AnalyticsSummary,
  type LimitsProvider,
  type PlanLimit,
  type PlanLimits,
} from "../../shared/analytics-ipc";
import { dayLabel } from "../session-time";
import { TileKindIcon } from "../tile-kind-icon";
import "./analytics.css";

type AnalyticsPageProps = {
  api: AnalyticsApi | null;
  onLeave: () => void;
  sidebarControls?: ReactNode;
  view: AnalyticsView;
  setView: Dispatch<SetStateAction<AnalyticsView>>;
  projects: Array<{id: string; label: string}>;
  onHistory: (day: DayHistory) => void;
};

type Measure = "cost" | "tokens";

const PERIODS: Array<{ id: AnalyticsPeriod; label: string }> = [
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All" },
];
const CLAUDE_COLORS = ["#D97757", "#c2b097", "#99b5a2", "#8E8E97"];
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WAITING_LABELS = ["<30 s", "30–60 s", "1–3 min", "3–10 min", "10–30 min", "30 min+"];

const VIEWS = (["Overview", "Usage", "Workflow"] as const).map(id => ({ id, label: id }));

export type AnalyticsView = {
  tab: "Overview" | "Usage" | "Workflow";
  period: AnalyticsPeriod;
  measure: Measure;
  projectId: string;
  breakdown: "model" | "day";
  day: string;
  scrollTop: number;
};

export const initialAnalyticsView: AnalyticsView = {
  tab: "Overview", period: "7d", measure: "cost", projectId: "", breakdown: "model", day: "", scrollTop: 0,
};

export type DayHistory = { day: string; ids: string[]; note: string };

export function AnalyticsPage({ api, onLeave, sidebarControls, projects, view, setView, onHistory }: AnalyticsPageProps) {
  const { period, measure, breakdown, tab, projectId, day } = view;
  const [result, setResult] = useState<{ key: string; summary?: AnalyticsSummary; error?: string }>();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const scroll = useRef(view.scrollTop);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const key = JSON.stringify([period, projectId, zone]);
  const summary = result?.key === key ? result.summary : undefined;
  const update = (patch: Partial<AnalyticsView>) => setView(current => ({ ...current, ...patch }));
  const changeScope = (patch: Partial<AnalyticsView>) => {
    scroll.current = 0;
    contentRef.current?.scrollTo(0, 0);
    update({ ...patch, day: "", scrollTop: 0 });
  };

  useLayoutEffect(() => {
    headingRef.current?.focus();
    const content = contentRef.current;
    return () => {
      const scrollTop = content?.scrollTop ?? 0;
      setView(current => ({ ...current, scrollTop }));
    };
  }, [setView]);

  useLayoutEffect(() => {
    if (summary && contentRef.current) contentRef.current.scrollTop = scroll.current;
  }, [summary, tab]);

  useEffect(() => {
    if (!api) return;
    let current = true;
    api.summary({ period, timeZone: zone, ...(projectId ? { projectId } : {}) }).then(
      (summary) => current && setResult({ key, summary }),
      (error: unknown) => current && setResult({ key, error: readError(error) }),
    );
    return () => { current = false; };
  }, [api, period, projectId, zone, key]);

  const stale = result?.key !== key;
  const empty = summary && !summary.models.length && !summary.messages.total;
  const colors = modelColors(summary?.models ?? []);
  const unpriced = summary?.models.length && summary.models.every(model => model.costUsd === null);

  return (
    <section
      className="analytics-page"
      aria-label="Analytics"
      aria-busy={stale || undefined}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onLeave();
      }}
    >
      <header className="analytics-header">
        {sidebarControls}
        <button type="button" className="analytics-back" onClick={onLeave} aria-label="Close Analytics" title="Back to workspace">
          <ArrowLeft size={17} aria-hidden="true" />
        </button>
        <h1 ref={headingRef} tabIndex={-1}>Analytics</h1>
        <Segmented label="Analytics view" options={VIEWS} value={tab} onChange={tab => {
          scroll.current = 0;
          update({ tab, scrollTop: 0 });
        }} />
      </header>
      <div className="analytics-content" ref={contentRef}>
        <div className="analytics-controls">
          <select aria-label="Analytics project" value={projectId} onChange={event => changeScope({ projectId: event.target.value })}>
            <option value="">All projects</option>
            {projects.map(project => <option key={project.id} value={project.id}>{project.label}</option>)}
            {projectId && !projects.some(project => project.id === projectId) && <option value={projectId}>Closed project</option>}
          </select>
          <Segmented label="Period" options={PERIODS} value={period} onChange={period => changeScope({ period })} />
          {summary && <span className="analytics-range">{rangeLabel(summary)}</span>}
        </div>
        {tab === "Overview" && <PlanLimitsSection api={api} />}
        {summary && !summary.recording && <p className="analytics-note">Recording is off. Only previously saved activity is available.</p>}
        {summary && summary.unlinkedEvents > 0 && <p className="analytics-note" role="status">
          {count(summary.unlinkedEvents, "event")} excluded from this project · {count(summary.unlinkedSessions, "session")} with no verified project. Included in All projects.
        </p>}
        {stale && <p className="analytics-note" role="status">Reading activity…</p>}
        {!stale && result?.error && <p className="analytics-note" role="alert">{result.error}</p>}
        {empty && summary.recording && <p className="analytics-note">No agent sessions were recorded in this period.</p>}
        {summary && !empty && (
          <div className={tab === "Workflow" ? "analytics-body analytics-workflow" : "analytics-body"}>
            {tab !== "Workflow" && <>
            <section className="analytics-spend" aria-label="Spend">
              <div className="analytics-section-head">
                <div>
                  <div className="analytics-meta">{measure === "cost" ? "Estimated API cost" : "Processed tokens"} · {count(summary.sessions, "session")}</div>
                  <div className="analytics-total">{measure === "cost" ? unpriced ? "Unpriced" : usd(summary.costUsd) : tokens(totalTokens(summary.models))}</div>
                </div>
                <Segmented label="Measure" options={[{ id: "cost", label: "Cost" }, { id: "tokens", label: "Tokens" }]} value={measure} onChange={measure => update({ measure })} />
              </div>
              <DailyChart summary={summary} measure={measure} colors={colors} day={day} select={day => update({ day })} />
              {day && api && <SelectedDay key={day} api={api} day={day} projectId={projectId} zone={zone}
                onHistory={onHistory} onClose={() => update({ day: "" })} />}
            </section>
            {tab === "Overview" ? <section className="analytics-section" aria-label="Models">
              <h2>Models</h2>
              <ModelTable summary={summary} measure={measure} colors={colors} />
            </section> : <>
            <section className="analytics-section" aria-label="Totals">
              <h2>Totals</h2>
              <dl className="analytics-metrics five">
                <Metric label="Processed tokens" value={tokens(totalTokens(summary.models))} />
                <Metric label="Cached input" value={tokens(sum(summary.models, "cacheRead"))} />
                <Metric label="Uncached input" value={tokens(sum(summary.models, "input") + sum(summary.models, "cacheWrite"))} note={`incl. ${tokens(sum(summary.models, "cacheWrite"))} cache writes`} />
                <Metric label="Output" value={tokens(sum(summary.models, "output"))} />
                <Metric label="Cache hit" value={percent(cacheHit(summary.models))} note="of input read from cache" />
              </dl>
            </section>

            <section className="analytics-shares" aria-label="Shares">
              <ShareBar
                label="Tokens by type"
                segments={[
                  { label: "Cached input", value: sum(summary.models, "cacheRead"), color: "#D97757", text: tokens(sum(summary.models, "cacheRead")) },
                  { label: "Cache write", value: sum(summary.models, "cacheWrite"), color: "#E8B08F", text: tokens(sum(summary.models, "cacheWrite")) },
                  { label: "Input", value: sum(summary.models, "input"), color: "#9A9AA3", text: tokens(sum(summary.models, "input")) },
                  { label: "Output", value: sum(summary.models, "output"), color: "var(--text-primary)", text: tokens(sum(summary.models, "output")) },
                ]}
              />
              <ShareBar
                label="Cost: your sessions and their subagents"
                segments={[
                  { label: "Main sessions", value: summary.cost.mainUsd, color: "#D97757", text: usd(summary.cost.mainUsd) },
                  { label: count(summary.cost.subagentRuns, "subagent"), value: summary.cost.subagentsUsd, color: "#C6A6FF", text: usd(summary.cost.subagentsUsd) },
                ]}
              />
            </section>

            <section className="analytics-section" aria-label="Breakdown">
              <div className="analytics-section-head">
                <h2>Breakdown</h2>
                <Segmented label="Breakdown by" options={[{ id: "model", label: "Model" }, { id: "day", label: "Day" }]} value={breakdown} onChange={breakdown => update({ breakdown })} />
              </div>
              {breakdown === "model" ? <ModelTable summary={summary} measure={measure} colors={colors} /> : <DayTable summary={summary} />}
            </section>

            </>}
            </>}
            {tab === "Workflow" && <>
            <WaitingSection summary={summary} />
            <WorkingSection summary={summary} />
            <ActivitySection summary={summary} />
            <ShellSection summary={summary} />
            <section className="analytics-section" aria-label="Model behaviour">
              <h2>Model behaviour</h2>
              <dl className="analytics-metrics five">
                {summary.models.flatMap((model) => summary.behaviour.outputTokensPerSec.filter((speed) => speed.model === model.model)).slice(0, 2).map((speed) => (
                  <Metric key={speed.model} label={modelLabel(speed.model)} value={`${Math.round(speed.value)} tok/s`} note="output speed" />
                ))}
                <Metric label="First token" value={summary.behaviour.firstTokenMs === null ? "–" : `${(summary.behaviour.firstTokenMs / 1000).toFixed(1)} s`} note="median" />
                <Metric label="Compactions" value={String(summary.behaviour.compactions)} note="context squeezed" />
                <Metric label="Rate limits" value={String(summary.behaviour.rateLimited)} note="requests refused" />
              </dl>
            </section>
            </>}
          </div>
        )}
      </div>
    </section>
  );
}

type LimitsReading = { at: number; plan: PlanLimits | null } | "failed";

/** What is left of each plan, whoever used it: the one part of the page that also counts work outside Alfred. */
function PlanLimitsSection({ api }: { api: AnalyticsApi | null }) {
  const [readings, setReadings] = useState<Partial<Record<LimitsProvider, LimitsReading>>>({});

  useEffect(() => {
    if (!api) return;
    let current = true;
    for (const provider of LIMITS_PROVIDERS) {
      const settle = (reading: LimitsReading) => current && setReadings((known) => ({ ...known, [provider]: reading }));
      api.planLimits(provider).then((plan) => settle({ at: Date.now(), plan }), () => settle("failed"));
    }
    return () => {
      current = false;
    };
  }, [api]);

  const shown = LIMITS_PROVIDERS.filter((provider) => {
    const reading = readings[provider];
    return reading === undefined || reading === "failed" || reading.plan !== null;
  });
  if (!api || shown.length === 0) return null;
  return (
    <section className="analytics-limits" aria-label="Plan limits">
      <div className="analytics-section-head">
        <h2>Plan limits</h2>
        <span className="analytics-faint">All use on your accounts, in Alfred or not</span>
      </div>
      <div className="analytics-limits-plans">
        {shown.map((provider) => <ProviderPlan key={provider} provider={provider} reading={readings[provider]} />)}
      </div>
    </section>
  );
}

function ProviderPlan({ provider, reading }: { provider: LimitsProvider; reading: LimitsReading | undefined }) {
  const name = AGENT_LABELS[provider];
  const plan = reading === undefined || reading === "failed" ? null : reading.plan;
  const message = reading === undefined ? "Reading…"
    : reading === "failed" ? `${name} did not report its limits.`
      : plan?.limits.length === 0 ? "No plan limits reported." : null;
  return (
    <section className="analytics-plan" aria-label={`${name} plan`} aria-busy={reading === undefined || undefined}>
      <h3><TileKindIcon kind={provider} size={14} />{name}</h3>
      {message && <p className="analytics-meta">{message}</p>}
      {plan?.limits.map((limit) => <LimitMeter key={limit.label} limit={limit} name={name} now={(reading as { at: number }).at} />)}
      {plan?.freeResets && <p className="analytics-meta">{count(plan.freeResets, "free reset")} available</p>}
    </section>
  );
}

function LimitMeter({ limit, name, now }: { limit: PlanLimit; name: string; now: number }) {
  const left = Math.round(Math.max(0, 100 - limit.usedPercent));
  return (
    <div className={left <= 10 ? "analytics-limit low" : "analytics-limit"}>
      <div><span>{limit.label}</span><span className="analytics-limit-left">{left}% left</span></div>
      <div className="analytics-limit-bar" role="meter" aria-label={`${name}, ${limit.label}, left`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={left}>
        <span style={{ width: `${left}%` }} />
      </div>
      <p className="analytics-meta">
        {limit.resetsAt === null ? "Nothing to reset yet" : limit.resetsAt <= now ? "Resets now" : `Resets in ${untilReset(limit.resetsAt - now)}`}
      </p>
    </div>
  );
}

function Segmented<T extends string>({ label, options, value, onChange }: {
  label: string;
  options: Array<{ id: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="analytics-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.id} type="button" aria-pressed={option.id === value} onClick={() => onChange(option.id)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Metric({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
      {note && <dd className="analytics-meta">{note}</dd>}
    </div>
  );
}

function ShareBar({ label, segments }: { label: string; segments: Array<{ label: string; value: number; color: string; text: string }> }) {
  const total = segments.reduce((sum, segment) => sum + segment.value, 0);
  return (
    <div className="analytics-share">
      <h2>{label}</h2>
      <div className="analytics-share-bar" aria-hidden="true">
        {segments.map((segment) => (
          <span key={segment.label} style={{ flexBasis: `max(4px, ${total > 0 ? (segment.value / total) * 100 : 0}%)`, background: segment.color }} />
        ))}
      </div>
      <ul aria-label={label}>
        {segments.map((segment) => (
          <li key={segment.label}>
            <span className="analytics-swatch" style={{ background: segment.color }} aria-hidden="true" />
            <span className="analytics-faint">{segment.label}</span>
            <span>{segment.text}{total > 0 && segment.value / total >= 0.01 ? ` · ${percent(segment.value / total)}` : ""}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function readError(error: unknown) {
  return /EACCES|EPERM|permission denied/i.test(String(error))
    ? "Alfred needs permission to read the agent event log."
    : "Alfred could not read the agent event log.";
}

function SelectedDay({ api, day, projectId, zone, onHistory, onClose }: {
  api: AnalyticsApi; day: string; projectId: string; zone: string; onHistory: (day: DayHistory) => void; onClose: () => void;
}) {
  const [result, setResult] = useState<AnalyticsDaySessions | string>();
  useEffect(() => {
    let current = true;
    api.daySessions({ day, timeZone: zone, ...(projectId ? { projectId } : {}) }).then(
      value => current && setResult(value), (error: unknown) => current && setResult(readError(error)),
    );
    return () => { current = false; };
  }, [day, projectId, zone, api]);
  const data = typeof result === "object" ? result : null;
  const ids = data?.sessions.map(session => session.clientId) ?? [];
  const note = data ? [
    count(data.counted, "session") + " counted",
    data.counted !== ids.length && count(ids.length, "conversation") + " available",
    data.unlinkedEvents > 0 && count(data.unlinkedEvents, "unlinked event") + (projectId ? " excluded" : ""),
  ].filter(Boolean).join(" · ") : "";
  return (
    <div className="analytics-selection" role="status">
      <strong>{dayLabel(day)}</strong>
      <span>{note || result && String(result) || "Finding conversations…"}</span>
      {ids.length > 0 && <button onClick={() => onHistory({ day, ids, note })}>View in History</button>}
      <button aria-label="Clear selected day" onClick={onClose}>×</button>
    </div>
  );
}

function DailyChart({ summary, measure, colors, day, select }: {
  summary: AnalyticsSummary; measure: Measure; colors: Map<string, string>; day: string; select: (day: string) => void;
}) {
  const series = summary.days.map(item => {
    const values = measure === "cost" ? item.costUsd : item.tokens;
    const total = Object.values(values).reduce((sum, value) => sum + value, 0);
    const unpriced = measure === "cost" && !Object.keys(values).length && Object.keys(item.tokens).length > 0;
    const label = unpriced ? "Unpriced" : measure === "cost" ? usd(total) : tokens(total);
    return { day: item.day, values, total, label };
  });
  const peak = Math.max(...series.map(item => item.total));
  const step = niceStep(peak / 3);
  const top = step * 3;
  const [every, setEvery] = useState(() => Math.ceil(series.length / 7));
  const focusIndex = Math.max(0, series.findIndex(item => item.day === day));
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = strip.current;
    if (!row || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const width = row.firstElementChild?.getBoundingClientRect().width;
      if (!width) return;
      const visibleDays = Math.round(row.clientWidth / width);
      setEvery(Math.max(1, Math.ceil(visibleDays / 7)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [series.length]);
  useLayoutEffect(() => {
    const row = strip.current;
    if (row && row.scrollWidth > row.clientWidth) {
      row.scrollLeft = day ? row.scrollWidth * (focusIndex + 0.5) / series.length - row.clientWidth / 2 : row.scrollWidth;
    }
  }, [series.length, day, focusIndex]);
  return <>
    <div className="analytics-chart">
      <div className="analytics-axis" aria-hidden="true">{[3,2,1,0].map(tick => (
        <span key={tick}>{measure === "cost" ? usd(tick * step, step >= 1) : tokens(tick * step)}</span>
      ))}</div>
      <div className="analytics-days" ref={strip} role="group" aria-label="Select a day">
        {series.map((item, index) => (
          <button type="button" key={item.day} aria-pressed={day === item.day}
            aria-label={item.day + " · " + item.label} title={dayLabel(item.day) + " · " + item.label}
            tabIndex={index === focusIndex ? 0 : -1}
            onKeyDown={event => {
              const next = event.key === "ArrowRight" ? index + 1 : event.key === "ArrowLeft" ? index - 1
                : event.key === "Home" ? 0 : event.key === "End" ? series.length - 1 : null;
              if (next === null) return;
              event.preventDefault();
              (strip.current?.children[next] as HTMLElement | undefined)?.focus();
            }}
            onClick={() => select(day === item.day ? "" : item.day)}>
            {Object.entries(item.values).map(([name,value]) => value > 0 &&
              <span key={name} style={{ background: colors.get(name), height: Math.max(1, value * 100 / top) + "%" }} />)}
            {(series.length - 1 - index) % every === 0 && <small>{dayLabel(item.day, series.length <= 7)}</small>}
          </button>
        ))}
      </div>
    </div>
    <div className="analytics-legend">
      {summary.models.map(model => (
        <span key={model.agent + model.model}>
          <i className="analytics-dot" style={{ background: colors.get(model.model) }} />
          <span>{modelLabel(model.model)}</span>
          {measure === "cost" ? model.costUsd === null ? "Unpriced" : usd(model.costUsd) : tokens(modelTokens(model))}
        </span>
      ))}
    </div>
  </>;
}

function ModelTable({ summary, measure, colors }: { summary: AnalyticsSummary; measure: Measure; colors: Map<string, string> }) {
  const value = (model: AnalyticsModel) => (measure === "cost" ? model.costUsd ?? 0 : modelTokens(model));
  const peak = Math.max(0, ...summary.models.map(value));
  return (
    <table className="analytics-table">
      <thead>
        <tr><th scope="col">#</th><th scope="col" className="wide">Model</th><th scope="col">Cost</th><th scope="col">Share</th><th scope="col">Tokens</th></tr>
      </thead>
      <tbody>
        {summary.models.map((model, index) => (
          <tr key={`${model.agent}:${model.model}`}>
            <td className="analytics-faint">{index + 1}</td>
            <td className="wide">
              <span className="analytics-table-model"><TileKindIcon kind={modelKind(model)} />{modelLabel(model.model)}</span>
              {peak > 0 && value(model) > 0 && (
                <span className="analytics-table-bar" aria-hidden="true">
                  <span style={{ width: `max(6px, ${(value(model) / peak) * 100}%)`, background: colors.get(model.model) }} />
                </span>
              )}
            </td>
            <td className={model.costUsd === null ? "analytics-faint" : undefined}>{model.costUsd === null ? "Unpriced" : usd(model.costUsd)}</td>
            <td className="analytics-faint">{model.costUsd === null || summary.costUsd === 0 ? "" : percent(model.costUsd / summary.costUsd)}</td>
            <td className="analytics-faint">{tokens(modelTokens(model))}{model.tokensPartial ? "+" : ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function DayTable({ summary }: { summary: AnalyticsSummary }) {
  return (
    <table className="analytics-table">
      <thead>
        <tr><th scope="col" className="wide">Day</th><th scope="col">Cost</th><th scope="col">Tokens</th></tr>
      </thead>
      <tbody>
        {[...summary.days].reverse().map((day) => (
          <tr key={day.day}>
            <td className="wide">{dayLabel(day.day)}</td>
            <td>{usd(Object.values(day.costUsd).reduce((total, value) => total + value, 0))}</td>
            <td className="analytics-faint">{tokens(Object.values(day.tokens).reduce((total, value) => total + value, 0))}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function WaitingSection({ summary }: { summary: AnalyticsSummary }) {
  const { waiting } = summary;
  const peak = Math.max(1, ...waiting.bins);
  return (
    <section className="analytics-turns" aria-label="Waiting on you">
      <div className="analytics-section-head"><h2>Waiting on you</h2><span className="analytics-faint">{count(waiting.answered + waiting.away, "turn end")}</span></div>
      <dl className="analytics-metrics three">
        <Metric label="Typical reply" value={duration(waiting.medianSec)} note="median" />
        <Metric label="Slow replies" value={duration(waiting.p90Sec)} note="1 in 10 slower" />
        <Metric label="Agents idle" value={duration(waiting.totalSec)} note="waiting for you" />
      </dl>
      <ul className="analytics-bars" aria-label="Replies by time to answer">
        {waiting.bins.map((value, index) => (
          <li key={WAITING_LABELS[index]}>
            <span className="analytics-faint">{WAITING_LABELS[index]}</span>
            <span className="analytics-bar" aria-hidden="true" style={{ width: `${(value / peak) * 100}%`, opacity: 0.35 + 0.65 * (value / peak) }} />
            <span>{value}</span>
          </li>
        ))}
      </ul>
      <p className="analytics-meta">
        From a turn's end to your next message.{waiting.away > 0 ? ` ${count(waiting.away, "gap")} over 4 h count as away.` : ""}
      </p>
    </section>
  );
}

function WorkingSection({ summary }: { summary: AnalyticsSummary }) {
  const { working } = summary;
  const minutes = working.minutesAtOnce.reduce((total, value) => total + value, 0);
  const levels = [
    { label: "1 session", value: working.minutesAtOnce[0], alpha: 0.45 },
    { label: "2 at once", value: working.minutesAtOnce[1], alpha: 0.75 },
    { label: "3 or more", value: working.minutesAtOnce[2], alpha: 1 },
  ].filter((level) => level.value > 0);
  return (
    <section className="analytics-turns" aria-label="Agents working">
      <div className="analytics-section-head"><h2>Agents working</h2><span className="analytics-faint">{count(working.turns, "turn")}</span></div>
      <dl className="analytics-metrics three">
        <Metric label="Agent time" value={duration(working.agentSec)} note="some session working" />
        <Metric label="Typical turn" value={duration(working.medianTurnSec)} note={`median · 1 in 10 over ${duration(working.p90TurnSec)}`} />
        <Metric label="Longest turn" value={duration(working.longestTurnSec)} />
      </dl>
      <div className="analytics-share">
        <span className="analytics-faint">Sessions working at once</span>
        <div className="analytics-share-bar" aria-hidden="true">
          {levels.map((level) => (
            <span key={level.label} style={{ flexBasis: `max(4px, ${minutes > 0 ? (level.value / minutes) * 100 : 0}%)`, background: `rgba(240, 240, 242, ${level.alpha})` }} />
          ))}
        </div>
        <ul aria-label="Sessions working at once">
          {levels.map((level) => (
            <li key={level.label}>
              <span className="analytics-swatch" style={{ background: `rgba(240, 240, 242, ${level.alpha})` }} aria-hidden="true" />
              <span className="analytics-faint">{level.label}</span>
              <span>{duration(level.value * 60)}{minutes > 0 ? ` · ${percent(level.value / minutes)}` : ""}</span>
            </li>
          ))}
        </ul>
      </div>
      <p className="analytics-meta">A turn runs from your message to the agent's stop.</p>
    </section>
  );
}

function ActivitySection({ summary }: { summary: AnalyticsSummary }) {
  const { byWeekdayHour, total } = summary.messages;
  const peak = Math.max(1, ...byWeekdayHour.flat());
  const busiestDay = byWeekdayHour.map((hours, index) => ({ index, total: hours.reduce((sum, value) => sum + value, 0) }))
    .sort((a, b) => b.total - a.total)[0];
  const busiest = byWeekdayHour.flatMap((hours, day) => hours.map((value, hour) => ({ day, hour, value }))).sort((a, b) => b.value - a.value)[0];
  const sentence = total === 0 || !busiest || !busiestDay
    ? "No messages from you in this period."
    : `Busiest on ${WEEKDAYS[busiestDay.index]}, ${count(busiestDay.total, "message")}; busiest hour ${WEEKDAYS[busiest.day]} ${String(busiest.hour).padStart(2, "0")}:00.`;
  return (
    <section className="analytics-section" aria-label="When you work">
      <div className="analytics-section-head"><h2>When you work</h2><span className="analytics-faint">{count(total, "message")}</span></div>
      <div className="analytics-heat" role="img" aria-label={`Your messages by weekday and hour. ${sentence}`}>
        {byWeekdayHour.map((hours, day) => [
          <span key={`d${day}`} className="analytics-faint">{WEEKDAYS[day]}</span>,
          ...hours.map((value, hour) => (
            <span key={`${day}-${hour}`} className="analytics-heat-cell" style={{ opacity: value > 0 ? 0.22 + 0.78 * (value / peak) : 0.06 }} />
          )),
        ])}
        <span />
        {Array.from({ length: 24 }, (_, hour) => <span key={`h${hour}`} className="analytics-heat-hour">{hour % 6 === 0 ? hour : ""}</span>)}
      </div>
      <p className="analytics-meta">{sentence}</p>
    </section>
  );
}

function ShellSection({ summary }: { summary: AnalyticsSummary }) {
  const { shell } = summary;
  const peak = Math.max(1, ...shell.programs.map((program) => program.count));
  return (
    <section className="analytics-section" aria-label="What agents run">
      <div className="analytics-section-head">
        <h2>What agents run</h2>
        <span className="analytics-faint">{count(shell.calls, "shell call")} · {shell.failed} failed</span>
      </div>
      <ul className="analytics-programs" aria-label="Programs in shell calls">
        {shell.programs.map((program) => (
          <li key={program.name}>
            <code>{program.name}</code>
            <span className="analytics-bar shell" aria-hidden="true" style={{ width: `${(program.count / peak) * 100}%` }} />
            <span className="analytics-faint">{program.count.toLocaleString("en-US")}</span>
          </li>
        ))}
      </ul>
      <p className="analytics-meta">Program names only, never arguments or paths. One call can run several.</p>
    </section>
  );
}

function modelColors(models: AnalyticsModel[]): Map<string, string> {
  const colors = new Map<string, string>();
  let claude = 0;
  for (const model of models) {
    const kind = modelKind(model);
    colors.set(model.model, kind === "codex" ? "#91abc7" : kind === "deepseek" ? "#a49cb9" : CLAUDE_COLORS[Math.min(claude++, CLAUDE_COLORS.length - 1)]!);
  }
  return colors;
}

function modelKind(model: AnalyticsModel): "claude" | "codex" | "deepseek" {
  if (model.agent === "codex") return "codex";
  return model.model.startsWith("deepseek") ? "deepseek" : "claude";
}

/** claude-opus-5-5 → Opus 5.5, deepseek-flash → DeepSeek Flash; other names as the agent wrote them. */
export function modelLabel(model: string): string {
  const claude = /^claude-([a-z]+)-(\d+(?:-\d+)*)/.exec(model);
  if (claude) return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]!.replaceAll("-", ".")}`;
  const deepSeek = /^deepseek-([a-z]+)/.exec(model);
  if (deepSeek) return `DeepSeek ${deepSeek[1]![0]!.toUpperCase()}${deepSeek[1]!.slice(1)}`;
  return model;
}

function modelTokens(model: AnalyticsModel): number {
  return model.tokens.input + model.tokens.cacheWrite + model.tokens.cacheRead + model.tokens.output;
}

function totalTokens(models: AnalyticsModel[]): number {
  return models.reduce((total, model) => total + modelTokens(model), 0);
}

function sum(models: AnalyticsModel[], key: keyof AnalyticsModel["tokens"]): number {
  return models.reduce((total, model) => total + model.tokens[key], 0);
}

function cacheHit(models: AnalyticsModel[]): number {
  const input = sum(models, "input") + sum(models, "cacheWrite") + sum(models, "cacheRead");
  return input === 0 ? 0 : sum(models, "cacheRead") / input;
}

function rangeLabel(summary: AnalyticsSummary): string {
  const first = summary.days[0]?.day;
  const last = summary.days.at(-1)?.day;
  if (!first || !last) return "";
  return first === last ? dayLabel(first) : `${dayLabel(first)} – ${dayLabel(last)}`;
}

export function usd(value: number, axis = false): string {
  if (axis || value >= 1000) return `$${Math.round(value).toLocaleString("en-US")}`;
  return `$${value.toFixed(2)}`;
}

export function tokens(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(value >= 1e8 ? 0 : 1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

function percent(value: number): string {
  return value > 0 && value < 0.01 ? "<1%" : `${Math.round(value * 100)}%`;
}

export function duration(seconds: number | null): string {
  if (seconds === null) return "–";
  if (seconds < 60) return `${Math.round(seconds)} s`;
  if (seconds < 600) return `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 36_000) return `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
}

function untilReset(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)} d ${hours % 24} h`;
  return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

function count(value: number, noun: string): string {
  return `${value.toLocaleString("en-US")} ${noun}${value === 1 ? "" : "s"}`;
}

function niceStep(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  return ([1, 2, 2.5, 5, 10].find((factor) => factor * magnitude >= value) ?? 10) * magnitude;
}
