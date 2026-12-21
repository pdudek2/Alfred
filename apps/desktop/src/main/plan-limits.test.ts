import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { claudeLimits, codexLimits, createPlanLimitsReader, geminiLimits } from "./plan-limits.js";

describe("plan limits", () => {
  it("reads Claude's sentences, their resets included", () => {
    const now = new Date(2026, 11, 30, 17, 0);
    expect(claudeLimits([
      "You are currently using your subscription to power your Claude Code usage",
      "",
      "Current session: 15% used · 1h 46m of 5h · resets 8:30pm (Europe/Warsaw)",
      "Current week (all models): 16.5% used · day 4 of 7 · resets Jan 2 at 3am (Europe/Warsaw)",
      "Current week (Opus): 0% used",
      "",
      "Last 24h · 74 requests · 2 sessions",
    ].join("\n"), now)).toEqual([
      { label: "5 hours", usedPercent: 15, resetsAt: new Date(2026, 11, 30, 20, 30).getTime() },
      { label: "Week", usedPercent: 16.5, resetsAt: new Date(2027, 0, 2, 3).getTime() },
      { label: "Week, Opus", usedPercent: 0, resetsAt: null },
    ]);
    expect(claudeLimits("You are using an API key.", now)).toEqual([]);
  });

  it("reads Codex's windows, whichever its plan has, and its free resets", () => {
    expect(codexLimits({
      rateLimits: { primary: { usedPercent: 98, windowDurationMins: 10_080, resetsAt: 1_797_887_883 }, secondary: null },
      rateLimitResetCredits: { availableCount: 1 },
    })).toEqual({ limits: [{ label: "Week", usedPercent: 98, resetsAt: 1_797_887_883_000 }], freeResets: 1 });
    expect(codexLimits({ rateLimits: { primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: null } } }))
      .toEqual({ limits: [{ label: "5 hours", usedPercent: 3, resetsAt: null }] });
  });

  it("reads Gemini's own limits out of agy's, as used rather than remaining", () => {
    const bucket = (id: string, remaining_fraction: number | undefined, reset_time: string) => ({ id, remaining_fraction, reset_time });
    expect(geminiLimits({ command: { data: { groups: [
      { buckets: [bucket("gemini-weekly", 0.7101, "2026-12-20T14:03:13Z"), bucket("gemini-5h", 1, "1970-01-01T00:00:00Z")] },
      { buckets: [bucket("3p-weekly", 0.5, "2026-12-20T14:03:13Z")] },
    ] } } })).toEqual([
      { label: "5 hours", usedPercent: 0, resetsAt: null },
      { label: "Week", usedPercent: 29, resetsAt: Date.parse("2026-12-20T14:03:13Z") },
    ]);
    expect(geminiLimits({ command: { data: { groups: [{ buckets: [bucket("gemini-5h", undefined, "")] }] } } })).toEqual([]);
  });

  it("caches CLI readings, retries errors and cancels outstanding reads at shutdown", async () => {
    const bin = await mkdtemp(path.join(tmpdir(), "alfred-limits-"));
    onTestFinished(() => rm(bin, { recursive: true, force: true }));
    const install = async (body: string) => {
      await writeFile(path.join(bin, "agy"), `#!/bin/sh\necho run >> "${bin}/runs"\n${body}\n`);
      await chmod(path.join(bin, "agy"), 0o755);
    };
    let now = 0;
    const shutdown = new AbortController();
    const read = createPlanLimitsReader({ cwd: bin, env: { PATH: `${bin}:/usr/bin:/bin` }, signal: shutdown.signal }, () => now);

    await expect(read("codex")).resolves.toBeNull();
    await install("exit 1");
    await expect(read("gemini")).rejects.toThrow();
    await install(`echo '{"command":{"data":{"groups":[{"buckets":[{"id":"gemini-5h","remaining_fraction":0.75,"reset_time":""}]}]}}}'`);
    const first = await read("gemini");
    expect(first).toEqual({ limits: [{ label: "5 hours", usedPercent: 25, resetsAt: null }] });
    expect(await read("gemini")).toBe(first);
    now = 61_000;
    expect(await read("gemini")).not.toBe(first);

    await writeFile(path.join(bin, "codex"), "#!/bin/sh\nexec /bin/cat >/dev/null\n", { mode: 0o755 });
    const pending = read("codex");
    shutdown.abort();
    await expect(pending).resolves.toBeNull();
    await expect(read("gemini")).resolves.toBeNull();
  });
});
