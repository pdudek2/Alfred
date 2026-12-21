import { AGENT_LABELS, launchedAgent } from "../shared/agent-command";
import type { SessionTile } from "./session-state";

type RestoredActionSession = {
  agentKind?: SessionTile["agentKind"] | undefined;
  args?: string[] | undefined;
  command?: string | undefined;
  resumeTarget?: SessionTile["resumeTarget"] | undefined;
};

export function restoredSessionActionLabel(
  session: RestoredActionSession,
  unsafe: boolean,
  armed: boolean,
): string {
  const agent = launchedAgent(session);

  if (!agent) return relaunchActionLabel(unsafe, armed);

  if (!hasExactResumeTarget(session)) {
    if (!unsafe) return "Resume latest";
    const verb = agent === "claude" ? "continue" : "resume";
    return armed ? `Confirm ${verb} latest` : `Review ${verb} latest`;
  }

  if (!unsafe) return "Resume";
  return armed ? "Confirm resume" : "Review resume";
}

export function restoredSessionActionTitle(session: RestoredActionSession): string {
  const agent = launchedAgent(session);
  if (agent && !hasExactResumeTarget(session)) return `Resume the latest ${AGENT_LABELS[agent]} conversation for this project.`;
  return "Resume this session";
}

/** Whether Resume reopens one known conversation rather than the project's latest. */
export function hasExactResumeTarget(session: Pick<RestoredActionSession, "args" | "resumeTarget">): boolean {
  if (session.resumeTarget?.sessionId) return true;
  return Boolean(session.args?.[0] === "resume" && session.args[1] && session.args[1] !== "--last");
}

function relaunchActionLabel(unsafe: boolean, armed: boolean): string {
  if (!unsafe) return "Resume";
  return armed ? "Confirm resume" : "Review resume";
}
