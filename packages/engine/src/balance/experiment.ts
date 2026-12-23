import type { Engine } from "../core/engine";
import { N, type Numerus } from "../nums";
import type { GameState } from "../state";
import { applyBotIntent } from "./harness";
import type { BotPolicy, GameMove } from "./types";

/** A measurable frontier. Currency values stay Decimal throughout the comparison. */
export interface ExperimentGoal {
  id: string;
  value(state: GameState, engine: Engine): Numerus;
  target: Numerus;
}

export interface ExperimentBranch {
  id: string;
  /** An actual paid action or explicitly labelled intervention, on a private copy. False means unavailable. */
  start?(state: GameState, engine: Engine): boolean;
  kind?: "action" | "ablation";
}

export interface ExperimentPolicy {
  id: string;
  /** A fresh policy for EVERY branch and resolution; no learned state leaks between runs. */
  make(): BotPolicy;
}

export interface ExperimentInput {
  state: GameState;
  makeEngine(tickMs: number): Engine;
  branches: ExperimentBranch[];
  policies: ExperimentPolicy[];
  goals: ExperimentGoal[];
  moves?: GameMove[];
  durationMs: number;
  /** Coarse then refined. Both are declared in the output; instability blocks a ranking. */
  ticks: readonly [number, number];
  decisionMs: number;
  sampleMs: number;
  /** Host automation, independent of human decisions. Run once after each economic tick. */
  automate?(state: GameState, engine: Engine, tMs: number): void;
  /** Relative tolerance on final values and event times, default 2%. */
  tolerance?: number;
}

export interface ExperimentRun {
  branch: string;
  /** Preserves whether the initial intervention was playable or a diagnostic ablation. */
  kind: "action" | "ablation";
  policy: string;
  tickMs: number;
  /** Scheduled goal-observation spacing; applied decisions add observations at their own timestamps. */
  goalObservationMs: number;
  available: boolean;
  actions: number;
  dropped: number;
  firstActions: { tMs: number; kind: string; code: string }[];
  /** reachedMs is the first observed crossing (sample/action), not an exact continuous event time. */
  goals: Record<string, { reachedMs: number | null; final: string }>;
  validationErrors: string[];
}

export interface ExperimentResult {
  durationMs: number;
  decisionMs: number;
  sampleMs: number;
  ticks: readonly [number, number];
  tolerance: number;
  runs: ExperimentRun[];
  /** A local check of each ranking metric: crossing time if reached, final value otherwise. It does not certify the entire trajectory. */
  convergence: {
    branch: string;
    kind: "action" | "ablation";
    policy: string;
    stable: boolean;
    reasons: string[];
    goals: Record<string, { stable: boolean; reasons: string[] }>;
  }[];
  /** Equal observations are explicit ties, including no-progress outcomes; never an invented winner. */
  rankings: Record<
    string,
    {
      status: "stable" | "tied" | "unstable" | "unavailable";
      bestFound: { branch: string; kind: "action" | "ablation"; policy: string } | null;
      tiedBest?: { branch: string; kind: "action" | "ablation"; policy: string }[];
    }
  >;
}

const aligned = (a: number, b: number) => Math.abs(a / b - Math.round(a / b)) < 1e-7;

function validate(input: ExperimentInput): void {
  const unique = (ids: string[], name: string) => {
    if (!ids.length || new Set(ids).size !== ids.length) throw new Error(`${name} must be nonempty and have unique ids`);
  };
  unique(
    input.branches.map((b) => b.id),
    "branches",
  );
  unique(
    input.policies.map((p) => p.id),
    "policies",
  );
  unique(
    input.goals.map((g) => g.id),
    "goals",
  );
  for (const n of [input.durationMs, input.decisionMs, input.sampleMs, ...input.ticks])
    if (!Number.isFinite(n) || n <= 0) throw new Error("Experiment clocks must be finite and positive");
  if (input.ticks[1] >= input.ticks[0]) throw new Error("Second tick must refine the first");
  for (const tick of input.ticks)
    for (const n of [input.durationMs, input.decisionMs, input.sampleMs]) if (!aligned(n, tick)) throw new Error("Duration, decisions and samples must align to both ticks");
  if (!Number.isFinite(input.tolerance ?? 0.02) || (input.tolerance ?? 0.02) < 0) throw new Error("Invalid convergence tolerance");
  for (const goal of input.goals) if (!N(goal.target).isFinite() || N(goal.target).lt(0)) throw new Error("Targets must be finite and nonnegative");
}

function play(input: ExperimentInput, branch: ExperimentBranch, policySpec: ExperimentPolicy, tickMs: number): ExperimentRun {
  const state = structuredClone(input.state);
  const engine = input.makeEngine(tickMs);
  if (engine.getTickLength() !== tickMs) throw new Error("makeEngine must use the requested tick");
  const policy = policySpec.make();
  const out: ExperimentRun = {
    branch: branch.id,
    kind: branch.kind ?? "action",
    policy: policySpec.id,
    tickMs,
    goalObservationMs: input.automate ? tickMs : input.sampleMs,
    available: branch.start?.(state, engine) ?? true,
    actions: 0,
    dropped: 0,
    firstActions: [],
    goals: {},
    validationErrors: [],
  };
  const sample = (t: number) => {
    for (const goal of input.goals) {
      const value = N(goal.value(state, engine));
      if (!value.isFinite()) throw new Error(`Non-finite goal ${goal.id}`);
      const prev = out.goals[goal.id];
      out.goals[goal.id] = { reachedMs: prev?.reachedMs ?? (value.gte(N(goal.target)) ? t : null), final: value.toString() };
    }
  };
  sample(0);
  if (!out.available) return out;
  const decide = (tMs: number) => {
    const intents = policy.decide({ state, engine, tSimMs: tMs });
    if (intents.length > 100) throw new Error("Experiment policy exceeded 100 intents in one decision");
    for (const intent of intents) {
      const applied = applyBotIntent(state, engine, intent, tMs, input.moves);
      if (applied) {
        out.actions++;
        if (out.firstActions.length < 24) out.firstActions.push({ tMs, kind: applied.kind, code: applied.code });
        sample(tMs);
      } else out.dropped++;
    }
  };
  decide(0);
  const total = Math.round(input.durationMs / tickMs);
  const decisionSteps = Math.round(input.decisionMs / tickMs);
  const sampleSteps = Math.round(input.sampleMs / tickMs);
  for (let i = 1; i <= total; i++) {
    engine.advance(state, tickMs);
    const tMs = i * tickMs;
    if (input.automate) {
      // A host automation can spend/reset the frontier immediately. Observe
      // before and after it so a short-lived crossing is not silently lost.
      sample(tMs);
      input.automate(state, engine, tMs);
      sample(tMs);
    } else if (i % sampleSteps === 0) sample(tMs);
    if (i % decisionSteps === 0 && i < total) decide(tMs);
  }
  sample(input.durationMs);
  out.validationErrors = [...state.stats.validationErrors];
  return out;
}

function relativeDifference(a: string, b: string): number {
  const x = N(a),
    y = N(b);
  const scale = x.abs().max(y.abs());
  return scale.eq(0) ? 0 : x.sub(y).abs().div(scale).toNumber();
}

function compare(a: ExperimentRun, b: ExperimentRun, goal: string): number {
  const x = a.goals[goal]!,
    y = b.goals[goal]!;
  if (x.reachedMs !== null || y.reachedMs !== null) {
    if (x.reachedMs === null) return 1;
    if (y.reachedMs === null) return -1;
    return x.reachedMs - y.reachedMs;
  }
  return N(y.final).cmp(N(x.final));
}

/**
 * Paid, paired counterfactuals over a policy portfolio, with a numerical refinement gate.
 * It reports the best FOUND continuation. It neither proves global optimality nor invents
 * event times beyond the observation window. Input state and policies are never reused.
 */
export function runExperiment(input: ExperimentInput): ExperimentResult {
  validate(input);
  const tolerance = input.tolerance ?? 0.02;
  const runs: ExperimentRun[] = [];
  const convergence: ExperimentResult["convergence"] = [];
  for (const branch of input.branches)
    for (const policy of input.policies) {
      const pair = input.ticks.map((tick) => play(input, branch, policy, tick));
      runs.push(...pair);
      const [a, b] = pair as [ExperimentRun, ExperimentRun];
      const reasons: string[] = [];
      if (a.available !== b.available) reasons.push("availability differs");
      if (a.validationErrors.length || b.validationErrors.length) reasons.push("engine validation failed");
      if (a.dropped || b.dropped) reasons.push("policy requested unavailable actions");
      const goals: ExperimentResult["convergence"][number]["goals"] = {};
      const globalReasons = [...reasons];
      for (const goal of input.goals) {
        const goalReasons = [...globalReasons];
        if (a.available && b.available) {
          const x = a.goals[goal.id]!,
            y = b.goals[goal.id]!;
          if ((x.reachedMs === null) !== (y.reachedMs === null)) goalReasons.push(`${goal.id}: frontier reachability differs`);
          else if (x.reachedMs !== null && y.reachedMs !== null) {
            if (Math.abs(x.reachedMs - y.reachedMs) > Math.max(a.goalObservationMs, b.goalObservationMs, Math.max(x.reachedMs, y.reachedMs) * tolerance))
              goalReasons.push(`${goal.id}: frontier time does not converge`);
          } else if (relativeDifference(x.final, y.final) > tolerance) goalReasons.push(`${goal.id}: final value does not converge`);
        }
        goals[goal.id] = { stable: goalReasons.length === 0, reasons: goalReasons };
        for (const reason of goalReasons) if (!reasons.includes(reason)) reasons.push(reason);
      }
      convergence.push({ branch: branch.id, kind: branch.kind ?? "action", policy: policy.id, stable: reasons.length === 0, reasons, goals });
    }
  const rankings: ExperimentResult["rankings"] = {};
  for (const goal of input.goals) {
    const best = input.ticks.map((tick) => runs.filter((r) => r.tickMs === tick && r.available).sort((a, b) => compare(a, b, goal.id))[0]);
    const [a, b] = best;
    const unstable = convergence.some((c) => !c.goals[goal.id]!.stable) || !!(a && b && (a.branch !== b.branch || a.policy !== b.policy));
    const tied = b ? runs.filter((r) => r.tickMs === input.ticks[1] && r.available && compare(r, b, goal.id) === 0) : [];
    rankings[goal.id] = {
      status: !b ? "unavailable" : unstable ? "unstable" : tied.length > 1 ? "tied" : "stable",
      bestFound: b && !unstable && tied.length === 1 ? { branch: b.branch, kind: b.kind, policy: b.policy } : null,
      ...(!unstable && tied.length > 1 && { tiedBest: tied.map((r) => ({ branch: r.branch, kind: r.kind, policy: r.policy })) }),
    };
  }
  return { durationMs: input.durationMs, decisionMs: input.decisionMs, sampleMs: input.sampleMs, ticks: input.ticks, tolerance, runs, convergence, rankings };
}
