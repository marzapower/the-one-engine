import type { Engine } from "../core/engine";
import { N, type Numerus } from "../nums";
import type { GameState } from "../state";
import { applyBotIntent } from "./harness";
import type { BotContext, BotIntent, BotPolicy, GameMove, SimAction } from "./types";

export interface TrajectoryGoal {
  id: string;
  value(state: GameState, engine: Engine): Numerus;
  target: Numerus;
  /** Stop at the first observed crossing, before any following automation/action. */
  stop?: boolean;
}

export type TrajectoryPhase = "initial" | "advance" | "automation" | "action";

export interface TrajectoryCheckpoint {
  tSimMs: number;
  phase: TrajectoryPhase;
  goalIds: string[];
  /** An owned copy: the callback can keep it without retaining the live trajectory. */
  state: GameState;
}

export interface TrajectoryDecision {
  tSimMs: number;
  scheduledAtMs: number;
  intents: BotIntent[];
  actions: SimAction[];
  dropped: BotIntent[];
  /** Intents remaining when a goal, budget or invalid action ended this decision. */
  unapplied: number;
}

/** The same runtime contract can drive an outer trajectory and its candidate rollouts. */
export interface TrajectoryRuntime {
  /** Use a fresh engine and policy per independent trajectory. The policy is reused throughout this run. */
  engine: Engine;
  policy: BotPolicy;
  moves?: GameMove[];
  decisionMs: number;
  /** Absolute next decision time after an actual decision; null disables further decisions. Must be > tSimMs. */
  nextDecisionAt?(tSimMs: number): number | null;
  /** Host automation is independent of decisions, including while the human policy is inactive. */
  automate?(state: GameState, engine: Engine, tSimMs: number): void;
  /** Defaults to the economic tick. Runs on the first economic observation at/after its due time, never at t=0. */
  automateEveryMs?: number;
  canAutomate?(tSimMs: number): boolean;
}

export interface TrajectoryInput extends TrajectoryRuntime {
  /** Copied once; never mutated by the runner. */
  state: GameState;
  durationMs: number;
  /** All reported/callback timestamps include this offset. Durations and budgets do not. Default 0. */
  initialTimeMs?: number;
  goals?: TrajectoryGoal[];
  onCheckpoint?(checkpoint: TrajectoryCheckpoint): void;
  /** Streaming post-decision log, even when the in-memory log is full. Context contains read-only live references. */
  onDecision?(decision: TrajectoryDecision, context: BotContext): void;
  /** Read-only live references, at t=0, intervals, and the actual end. Clone explicitly if retaining a state. */
  onSample?(context: BotContext): void;
  /** Defaults to decisionMs. Like other clocks, samples are observed on the first economic tick at/after due. */
  sampleEveryMs?: number;
  /** Default 256; 0 retains no decisions. Does not affect the streaming callback. */
  maxDecisionRecords?: number;
  maxIntentsPerDecision?: number;
  maxTicks?: number;
  maxDecisions?: number;
  maxWallMs?: number;
  shouldCancel?(context: BotContext): boolean | string;
  /** Monotonic wall clock, injectable for budget tests. Defaults to performance.now. */
  now?(): number;
}

export interface TrajectoryResult {
  state: GameState;
  policyId: string;
  initialTimeMs: number;
  requestedDurationMs: number;
  endedAtMs: number;
  simulatedMs: number;
  /** Requested duration not played, including sub-tick residue. Never credited as production. */
  unprocessedMs: number;
  termination: "horizon" | "goal" | "budget" | "cancelled" | "invalid";
  reason: string | null;
  valid: boolean;
  tickMs: number;
  goalObservationMs: number;
  decisionMs: number;
  sampleEveryMs: number;
  automateEveryMs: number | null;
  maxDecisionLatenessMs: number;
  maxAutomationLatenessMs: number;
  ticks: number;
  decisions: number;
  actions: number;
  dropped: number;
  goals: Record<string, { reachedMs: number | null; final: string; peak: string }>;
  milestones: { goalId: string; tSimMs: number; phase: TrajectoryPhase }[];
  decisionLog: TrajectoryDecision[];
  decisionLogOmitted: number;
  validationErrors: string[];
  issues: string[];
  /** Wall time is diagnostic, not deterministic game time. Policy time includes any nested rollouts. */
  timing: { wallMs: number; advanceMs: number; policyMs: number; automationMs: number; observationMs: number; callbackMs: number };
  budgets: { maxTicks: number | null; maxDecisions: number | null; maxWallMs: number | null };
}

function assertInput(input: TrajectoryInput): void {
  for (const [name, value] of Object.entries({ durationMs: input.durationMs, initialTimeMs: input.initialTimeMs ?? 0 }))
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be finite and nonnegative`);
  for (const [name, value] of Object.entries({
    decisionMs: input.decisionMs,
    tickMs: input.engine.getTickLength(),
    automateEveryMs: input.automateEveryMs ?? input.engine.getTickLength(),
    sampleEveryMs: input.sampleEveryMs ?? input.decisionMs,
  }))
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be finite and positive`);
  for (const [name, value] of Object.entries({
    maxDecisionRecords: input.maxDecisionRecords ?? 256,
    maxIntentsPerDecision: input.maxIntentsPerDecision ?? 100,
    maxTicks: input.maxTicks,
    maxDecisions: input.maxDecisions,
  }))
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw new Error(`${name} must be a nonnegative safe integer`);
  if (input.maxWallMs !== undefined && (!Number.isFinite(input.maxWallMs) || input.maxWallMs < 0)) throw new Error("maxWallMs must be finite and nonnegative");
  const ids = new Set<string>();
  for (const goal of input.goals ?? []) {
    if (!goal.id || ids.has(goal.id)) throw new Error("Goals must have unique, nonempty ids");
    ids.add(goal.id);
    if (!N(goal.target).isFinite() || N(goal.target).lt(0)) throw new Error(`Invalid target for goal ${goal.id}`);
  }
  const start = input.initialTimeMs ?? 0;
  if (!Number.isFinite(start + input.durationMs) || (input.durationMs > 0 && start + input.durationMs === start))
    throw new Error("Trajectory clock cannot represent the requested duration");
}

/**
 * Runs the real engine in fixed steps, with independent decision/automation clocks.
 * Goals are first observed crossings, not interpolated continuous event times.
 * No game time is jumped, batched past an observation, or silently discarded:
 * a final fraction smaller than one tick remains in `unprocessedMs`.
 * Budget/cancellation checks are cooperative between callbacks and economic ticks;
 * a single long policy call cannot be preempted. No global optimality is implied.
 */
export function runTrajectory(input: TrajectoryInput): TrajectoryResult {
  assertInput(input);
  const now = input.now ?? (() => performance.now());
  const started = now();
  const { engine, policy } = input;
  const state = structuredClone(input.state);
  const tickMs = engine.getTickLength();
  const initialTimeMs = input.initialTimeMs ?? 0;
  const goals = (input.goals ?? []).map((goal) => ({ ...goal, targetValue: N(goal.target) }));
  const automationMs = input.automateEveryMs ?? tickMs;
  const out: TrajectoryResult = {
    state,
    policyId: policy.id,
    initialTimeMs,
    requestedDurationMs: input.durationMs,
    endedAtMs: initialTimeMs,
    simulatedMs: 0,
    unprocessedMs: input.durationMs,
    termination: "horizon",
    reason: null,
    valid: true,
    tickMs,
    goalObservationMs: tickMs,
    decisionMs: input.decisionMs,
    sampleEveryMs: input.sampleEveryMs ?? input.decisionMs,
    automateEveryMs: input.automate ? automationMs : null,
    maxDecisionLatenessMs: 0,
    maxAutomationLatenessMs: 0,
    ticks: 0,
    decisions: 0,
    actions: 0,
    dropped: 0,
    goals: {},
    milestones: [],
    decisionLog: [],
    decisionLogOmitted: 0,
    validationErrors: [],
    issues: [],
    timing: { wallMs: 0, advanceMs: 0, policyMs: 0, automationMs: 0, observationMs: 0, callbackMs: 0 },
    budgets: { maxTicks: input.maxTicks ?? null, maxDecisions: input.maxDecisions ?? null, maxWallMs: input.maxWallMs ?? null },
  };
  let stopped = false;
  let revision = 0;
  let sampledRevision = -1;
  const end = (termination: TrajectoryResult["termination"], reason: string) => {
    stopped = true;
    out.termination = termination;
    out.reason = reason;
    if (termination === "invalid") out.issues.push(reason);
  };
  const context = (): BotContext => ({ state, engine, tSimMs: out.endedAtMs });
  const timed = <T>(key: Exclude<keyof TrajectoryResult["timing"], "wallMs">, fn: () => T): T => {
    const before = now();
    try {
      return fn();
    } finally {
      out.timing[key] += Math.max(0, now() - before);
    }
  };
  const checkValidity = () => {
    if (state.stats.validationErrors.length) end("invalid", "engine validation failed");
    else if (engine.getTickLength() !== tickMs) end("invalid", "runtime changed the fixed economic tick");
    return !stopped;
  };
  const checkInterrupt = () => {
    if (stopped) return false;
    if (input.maxWallMs !== undefined && now() - started >= input.maxWallMs) end("budget", "maxWallMs");
    if (!stopped) {
      const cancellation = input.shouldCancel?.(context());
      if (cancellation) end("cancelled", typeof cancellation === "string" ? cancellation : "shouldCancel");
    }
    return !stopped;
  };
  const sample = () => {
    if (input.onSample && sampledRevision !== revision) {
      timed("callbackMs", () => input.onSample!(context()));
      sampledRevision = revision;
    }
  };
  const observe = (phase: TrajectoryPhase) => {
    const newlyReached: string[] = [];
    let stopGoal: string | undefined;
    timed("observationMs", () => {
      for (const goal of goals) {
        const value = N(goal.value(state, engine));
        if (!value.isFinite()) {
          end("invalid", `Non-finite goal ${goal.id}`);
          return;
        }
        const previous = out.goals[goal.id];
        const reached = (previous?.reachedMs ?? null) === null && value.gte(goal.targetValue);
        out.goals[goal.id] = {
          reachedMs: previous?.reachedMs ?? (reached ? out.endedAtMs : null),
          final: value.toString(),
          peak: previous ? value.max(N(previous.peak)).toString() : value.toString(),
        };
        if (reached) {
          newlyReached.push(goal.id);
          out.milestones.push({ goalId: goal.id, tSimMs: out.endedAtMs, phase });
          if (goal.stop) stopGoal ??= goal.id;
        }
      }
    });
    if (stopped) return;
    if (newlyReached.length && input.onCheckpoint)
      timed("callbackMs", () => input.onCheckpoint!({ tSimMs: out.endedAtMs, phase, goalIds: newlyReached, state: structuredClone(state) }));
    if (stopGoal) end("goal", stopGoal);
  };
  let nextDecision: number | null = initialTimeMs;
  let nextAutomation = initialTimeMs + automationMs;
  let nextSample = initialTimeMs + out.sampleEveryMs;
  const epsilon = tickMs * 1e-9;
  const isDue = (at: number) => out.endedAtMs + epsilon >= at;
  const after = (period: number) => initialTimeMs + (Math.floor((out.simulatedMs + epsilon) / period) + 1) * period;
  const decide = () => {
    if (nextDecision === null || !checkInterrupt()) return;
    if (input.maxDecisions !== undefined && out.decisions >= input.maxDecisions) {
      end("budget", "maxDecisions");
      return;
    }
    const scheduledAtMs = nextDecision;
    out.maxDecisionLatenessMs = Math.max(out.maxDecisionLatenessMs, out.endedAtMs - scheduledAtMs);
    out.decisions++;
    const intents = timed("policyMs", () => policy.decide(context()));
    const record: TrajectoryDecision = { tSimMs: out.endedAtMs, scheduledAtMs, intents: structuredClone(intents), actions: [], dropped: [], unapplied: intents.length };
    if (intents.length > (input.maxIntentsPerDecision ?? 100)) end("invalid", "policy exceeded maxIntentsPerDecision");
    for (const intent of intents) {
      if (!checkInterrupt()) break;
      const action = applyBotIntent(state, engine, intent, out.endedAtMs, input.moves);
      record.unapplied--;
      if (!action) {
        out.dropped++;
        record.dropped.push(intent);
        end("invalid", "policy requested an unavailable action");
        break;
      }
      out.actions++;
      revision++;
      record.actions.push(action);
      if (!checkValidity()) break;
      observe("action");
    }
    if (out.decisionLog.length < (input.maxDecisionRecords ?? 256)) out.decisionLog.push(structuredClone(record));
    else out.decisionLogOmitted++;
    if (input.onDecision) timed("callbackMs", () => input.onDecision!(record, context()));
    if (!stopped) {
      nextDecision = input.nextDecisionAt ? input.nextDecisionAt(out.endedAtMs) : after(input.decisionMs);
      if (nextDecision !== null && (!Number.isFinite(nextDecision) || nextDecision <= out.endedAtMs)) end("invalid", "nextDecisionAt must return a future finite time or null");
    }
  };
  try {
    // Bootstrap validation without an economic tick or a t=0 production grant.
    timed("advanceMs", () => engine.advance(state, 0));
    if (checkValidity()) {
      observe("initial");
      sample();
    }
    if (!stopped && input.durationMs > 0) decide();
    const quotient = input.durationMs / tickMs;
    const fullTicks = Math.abs(quotient - Math.round(quotient)) < 1e-9 ? Math.round(quotient) : Math.floor(quotient);
    while (!stopped && out.ticks < fullTicks && checkInterrupt()) {
      if (input.maxTicks !== undefined && out.ticks >= input.maxTicks) {
        end("budget", "maxTicks");
        break;
      }
      timed("advanceMs", () => engine.advance(state, tickMs));
      out.ticks++;
      revision++;
      out.simulatedMs = Math.min(input.durationMs, out.ticks * tickMs);
      out.endedAtMs = initialTimeMs + out.simulatedMs;
      if (!checkValidity()) break;
      observe("advance");
      if (stopped || !checkInterrupt()) break;
      if (input.automate && isDue(nextAutomation)) {
        out.maxAutomationLatenessMs = Math.max(out.maxAutomationLatenessMs, out.endedAtMs - nextAutomation);
        if (!input.canAutomate || input.canAutomate(out.endedAtMs)) {
          timed("automationMs", () => input.automate!(state, engine, out.endedAtMs));
          revision++;
          if (!checkValidity()) break;
          observe("automation");
        }
        nextAutomation = after(automationMs);
      }
      // A terminal state is observable; no extra player gesture is granted there.
      if (!stopped && out.ticks < fullTicks && nextDecision !== null && isDue(nextDecision)) decide();
      if (isDue(nextSample)) {
        sample();
        nextSample = after(out.sampleEveryMs);
      }
    }
    sample();
  } catch (error) {
    end("invalid", error instanceof Error ? error.message : String(error));
  }
  out.validationErrors = [...state.stats.validationErrors];
  out.valid = out.termination !== "invalid" && out.dropped === 0 && out.validationErrors.length === 0;
  out.unprocessedMs = Math.max(0, input.durationMs - out.simulatedMs);
  out.timing.wallMs = Math.max(0, now() - started);
  return out;
}
