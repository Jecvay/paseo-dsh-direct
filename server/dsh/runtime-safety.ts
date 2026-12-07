import type { HostAgent, HostContext, HostServices } from "./host.js";

/**
 * Tracks published subagent runs between `subagent/start` and `subagent/end`.
 *
 * The subagent manager emits `subagent/end` only after an activation's
 * teardown finishes, its completion notice is delivered to the parent inbox,
 * and parent ownership is released. While a run is in this table, stopping the
 * bridge would lose an external child or a local child's settlement notice.
 */
export class SubagentRunTracker {
  private readonly activeByRoot = new Map<string, Set<string>>();
  private readonly rootByRun = new Map<string, string | undefined>();

  /**
   * Subscribe inside a root session's `setup(agentCtx)` so direct delegations
   * of that root always resolve to `rootId`, even for external backends whose
   * child id is not in `ctx.agents` or `session/created`.
   */
  observeRootScope(rootId: string, agentCtx: HostContext): void {
    agentCtx.on("subagent/start", (info) => {
      if (typeof info?.runId === "string" && info.runId) {
        this.startRun(rootId, info.runId);
      }
    });
    agentCtx.on("subagent/end", (info) => {
      if (typeof info?.runId === "string" && info.runId) {
        this.endRun(info.runId);
      }
    });
  }

  /**
   * Observe every process-level run, including external children whose parent
   * is outside the bridge-owned session tree.
   */
  observeHost(
    ctx: HostContext,
    resolveRoot: (childId: string) => string | undefined,
  ): Array<() => void> {
    return [
      ctx.on("subagent/start", (info) => {
        if (typeof info?.runId !== "string" || !info.runId) return;
        if (this.rootByRun.has(info.runId)) return;
        const rootId =
          typeof info.id === "string" ? resolveRoot(info.id) : undefined;
        this.startRun(rootId, info.runId);
      }),
      ctx.on("subagent/end", (info) => {
        if (typeof info?.runId === "string" && info.runId) {
          this.endRun(info.runId);
        }
      }),
    ];
  }

  hasActiveRuns(rootId?: string): boolean {
    return rootId === undefined
      ? this.rootByRun.size > 0
      : (this.activeByRoot.get(rootId)?.size ?? 0) > 0;
  }

  clearRoot(rootId: string): void {
    const runs = this.activeByRoot.get(rootId);
    if (runs) {
      for (const runId of runs) this.rootByRun.delete(runId);
      this.activeByRoot.delete(rootId);
    }
  }

  clearAll(): void {
    this.activeByRoot.clear();
    this.rootByRun.clear();
  }

  private startRun(rootId: string | undefined, runId: string): void {
    const existing = this.rootByRun.get(runId);
    if (existing && existing !== rootId) {
      this.activeByRoot.get(existing)?.delete(runId);
    }
    this.rootByRun.set(runId, rootId);
    if (rootId === undefined) return;
    let set = this.activeByRoot.get(rootId);
    if (!set) {
      set = new Set();
      this.activeByRoot.set(rootId, set);
    }
    set.add(runId);
  }

  private endRun(runId: string): void {
    const rootId = this.rootByRun.get(runId);
    this.rootByRun.delete(runId);
    if (!rootId) return;
    const set = this.activeByRoot.get(rootId);
    if (!set) return;
    set.delete(runId);
    if (set.size === 0) this.activeByRoot.delete(rootId);
  }
}

export interface RuntimeSafetyInput {
  ctx: HostContext;
  sessionId: string;
  rootAgent: HostAgent | undefined;
  hasBridgeActivity: () => boolean;
  hasActiveSubagentRuns: () => boolean;
}

/**
 * Decide whether releasing this DSH session runtime loses in-flight work.
 *
 * This query is strictly read-only: it never cancels, disposes, mutates, or
 * leaves behind uncancelled listeners. Any missing required inspection surface
 * or thrown error fails closed (`false`).
 */
export async function canStopSessionRuntime(
  input: RuntimeSafetyInput,
): Promise<boolean> {
  let disposeScheduleObserver: (() => void) | undefined;
  try {
    if (input.hasBridgeActivity() || input.hasActiveSubagentRuns()) return false;
    const root = input.rootAgent;
    if (!root || String(root.id) !== input.sessionId) return false;
    const agents = input.ctx.get("agents");
    const jobs = input.ctx.get("jobs");
    const goals = input.ctx.get("goals");
    const schedule = input.ctx.get("schedule");
    if (
      !agents ||
      typeof agents.get !== "function" ||
      typeof agents.list !== "function" ||
      !jobs ||
      typeof jobs.list !== "function" ||
      (goals && typeof goals.get !== "function") ||
      (schedule &&
        typeof schedule.catalog !== "function" &&
        typeof schedule.list !== "function")
    ) {
      return false;
    }

    let scheduleChanged = false;
    if (schedule) {
      disposeScheduleObserver = input.ctx.on("schedule/changed", () => {
        scheduleChanged = true;
      });
    }
    // Stopping the bridge exits the entire DSH process, including agents
    // started by the profile or schedule runtime outside this session's tree.
    const readAgents = (): HostAgent[] => {
      if (agents.get(input.sessionId) !== root) return [];
      const live = agents.list!();
      return Array.isArray(live) && live.includes(root) ? live : [];
    };
    const liveAgents = readAgents();
    if (liveAgents.length === 0 || !(await areAgentsQuiescent(liveAgents))) return false;
    if (schedule && (await hasActiveSchedules(schedule, liveAgents))) {
      return false;
    }

    // Schedule reads yield to arbitrary runtime work. Probe maintenance again,
    // then re-read every synchronous veto before returning the decision.
    if (!(await areAgentsQuiescent(liveAgents))) return false;
    const currentAgents = readAgents();
    if (
      scheduleChanged ||
      input.hasBridgeActivity() ||
      input.hasActiveSubagentRuns() ||
      currentAgents.length !== liveAgents.length ||
      currentAgents.some((agent) => !liveAgents.includes(agent))
    ) {
      return false;
    }
    for (const agent of liveAgents) {
      if (!isAgentSynchronouslyIdle(agent)) return false;
      const goal = goals?.get(agent);
      if (goal?.phase === "active" && goal.activation === "armed") return false;
    }
    // DSH fences `jobs.list(caller)` to `owner === undefined || owner === caller`.
    // Inspect unowned jobs plus every live agent's owned jobs so no running work
    // in this bridge process can be missed.
    if (hasActiveJob(jobs.list())) return false;
    for (const agent of liveAgents) {
      if (hasActiveJob(jobs.list(String(agent.id)))) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      disposeScheduleObserver?.();
    } catch {
      return false;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSettledJob(job: unknown): boolean {
  if (!isRecord(job)) return false;
  return (
    job.status === "completed" ||
    job.status === "killed" ||
    job.status === "failed"
  );
}

function hasActiveJob(views: unknown): boolean {
  return !Array.isArray(views) || views.some((job) => !isSettledJob(job));
}

function isInactiveScheduleEntry(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  if (entry.executionActive !== undefined && entry.executionActive !== false) {
    return false;
  }
  return (
    entry.status === "paused" ||
    entry.status === "ended" ||
    entry.status === "inactive"
  );
}

interface SchedulePage {
  items: readonly unknown[];
  total: number;
  offset?: number;
  shown?: number;
}

function isSchedulePage(value: unknown): value is SchedulePage {
  if (!isRecord(value)) return false;
  if (
    !Array.isArray(value.items) ||
    typeof value.total !== "number" ||
    !Number.isSafeInteger(value.total) ||
    value.total < 0
  ) {
    return false;
  }
  if (
    value.offset !== undefined &&
    (typeof value.offset !== "number" ||
      !Number.isSafeInteger(value.offset) ||
      value.offset < 0)
  ) {
    return false;
  }
  if (
    value.shown !== undefined &&
    (typeof value.shown !== "number" ||
      !Number.isSafeInteger(value.shown) ||
      value.shown !== value.items.length)
  ) {
    return false;
  }
  return true;
}

function isValidSchedulePageWindow(
  page: SchedulePage,
  expectedOffset: number,
  expectedTotal: number,
  requireOffset: boolean,
): boolean {
  if (page.total !== expectedTotal) return false;
  if (requireOffset && page.offset === undefined) return false;
  if (page.offset !== undefined && page.offset !== expectedOffset) return false;
  if (expectedOffset + page.items.length > expectedTotal) return false;
  return true;
}

const SCHEDULE_PAGE_LIMIT = 500;

async function hasActiveSchedules(
  schedule: NonNullable<HostServices["schedule"]>,
  liveAgents: readonly HostAgent[],
): Promise<boolean> {
  if (typeof schedule.catalog === "function") {
    const entries = await schedule.catalog();
    if (!Array.isArray(entries)) return true;
    return entries.some((entry) => !isInactiveScheduleEntry(entry));
  }
  if (typeof schedule.list !== "function") return true;
  const first = await schedule.list({ sessionId: String(liveAgents[0]!.id) });
  if (Array.isArray(first)) {
    if (first.length > 0) return true;
    for (const agent of liveAgents.slice(1)) {
      const active = await schedule.list({ sessionId: String(agent.id) });
      if (!Array.isArray(active) || active.length > 0) return true;
    }
    return false;
  }
  if (!isSchedulePage(first)) return true;
  const needsMorePages = first.items.length < first.total;
  if (!isValidSchedulePageWindow(first, 0, first.total, needsMorePages)) {
    return true;
  }
  if (first.items.length === 0 && first.total > 0) return true;
  if (first.items.some((entry) => !isInactiveScheduleEntry(entry))) return true;
  let offset = first.items.length;
  while (offset < first.total) {
    const page = await schedule.list({ offset, limit: SCHEDULE_PAGE_LIMIT });
    if (
      !isSchedulePage(page) ||
      !isValidSchedulePageWindow(page, offset, first.total, true) ||
      page.items.length === 0
    ) {
      return true;
    }
    if (page.items.some((entry) => !isInactiveScheduleEntry(entry))) return true;
    offset += page.items.length;
  }
  return false;
}

function isAgentSynchronouslyIdle(agent: HostAgent): boolean {
  if (agent.status !== "idle") return false;
  const inbox = agent.inbox;
  if (
    !inbox ||
    !Array.isArray(inbox.nextTurn) ||
    !Array.isArray(inbox.nextStep)
  ) {
    return false;
  }
  return inbox.nextTurn.length === 0 && inbox.nextStep.length === 0;
}

// Repeated safety queries during a long maintenance job must not attach another
// whenIdle continuation to the same unfinished activity on every request.
const idleObservations = new WeakMap<
  HostAgent,
  { state: "pending" | "idle" | "failed" }
>();

async function areAgentsQuiescent(agents: readonly HostAgent[]): Promise<boolean> {
  const observations = [];
  for (const agent of agents) {
    if (!isAgentSynchronouslyIdle(agent) || typeof agent.whenIdle !== "function") {
      return false;
    }
    let observation = idleObservations.get(agent);
    if (!observation || observation.state !== "pending") {
      observation = { state: "pending" };
      idleObservations.set(agent, observation);
      const current = observation;
      void Promise.resolve(agent.whenIdle()).then(
        () => { current.state = "idle"; },
        () => { current.state = "failed"; },
      );
    }
    observations.push(observation);
  }
  // DSH's async whenIdle awaits activityDone and checks that its identity has
  // not changed. Allow that resolved-promise path to finish without waiting for
  // pending maintenance, timers, or attaching listeners to a long-lived race.
  await Promise.resolve().then(() => undefined).then(() => undefined);
  return observations.every((observation) => observation.state === "idle") &&
    agents.every(isAgentSynchronouslyIdle);
}
