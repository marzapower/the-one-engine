import type { Engine } from "../../core/engine";
import type { Prestige } from "../../models/base";
import type { GameState } from "../../state";
import { type PresenceProfile, canTapAt, isOpen, nextOpenAt } from "../calibration/presence";
import { type CalibrationPrestigeRule, type ProducerMode, type RunAutomation, createRunPolicy, producerIntents } from "../calibration/run-policy";
import type { ShopOrder } from "../calibration/types";
import type { ResolvedClickable } from "../definition";
import { applyBotIntent, runBalanceSim } from "../harness";
import { MetricsCollector } from "../metrics";
import { DEFAULT_HARNESS_PARAMS } from "../types";
import type { BalanceReport, BotIntent, BotPolicy, GameMove } from "../types";
import { layersOf, primaryLog } from "./goals";
import { type UpgradeReservation, reservePurchases, withUpgradeReservation } from "./reservation";
import type { RolloutOutcome } from "./types";

const MINUTE_MS = 60_000;

/** The routine that plays a rollout on after the first intents (the same as the calibration run). */
export interface RolloutRoutine {
  producerCurrency: string;
  movePriority: string[];
  presence?: PresenceProfile;
  automation?: RunAutomation;
  shopOrder?: ShopOrder;
  /** Without an order: the upgrades the continuation buys cheapest-first (the ones the planner has approved); absent = every shop upgrade. */
  shopCodes?: ReadonlySet<string>;
}

export interface RolloutInput {
  /** Engine of the rollouts; reused across calls (it validates once). Never the engine of the run being decided. */
  engine: Engine;
  /** Not mutated: the rollout plays on a copy. */
  state: GameState;
  /** Absolute instant of the decision (the presence profile reads absolute times). */
  tSimMs: number;
  horizonMs: number;
  /** Applied on the copy before any time passes. */
  first: BotIntent[];
  mode: ProducerMode;
  layers: Prestige[];
  /** The routine prestiges the layers up to this one (by rate); never the ones above, which the planner decides. */
  topLayer: number;
  routine: RolloutRoutine;
  moves: GameMove[];
  clickable?: ResolvedClickable;
  openTickMs: number;
  closedTickMs: number;
  /** Plays the visits of the copy instead of the routine (depth 2). Receives absolute times. */
  continuation?: BotPolicy;
  /** Reserve the target's purchase pools until its level is acquired. */
  reservation?: UpgradeReservation;
  /** After `first`, buy the producers as `mode` does now (what the planner's next round would do after an immediate action). */
  spendAfter?: boolean;
  /**
   * log10 of the primary amount that wins the race: the peak the baseline
   * reached (so a candidate answers "do you get there sooner?"). Absent: the
   * rollout races to its own peak (the baseline itself).
   */
  raceTarget?: number;
}

/** Records only what the outcome needs: the end, the peak of every layer entry and of the primary (with its time), and when the primary won the race. */
class RolloutCollector extends MetricsCollector {
  endMs = 0;
  peakLayers: number[] = [];
  peakPrimary = -1;
  peakPrimaryMs = 0;
  raceMs: number | null = null;
  constructor(
    private readonly rolloutEngine: Engine,
    private readonly layers: Prestige[],
    /** log10 of the primary amount that wins the race; undefined = the rollout's own peak. */
    private readonly raceTarget: number | undefined,
  ) {
    super(rolloutEngine);
  }
  override onSample(state: GameState, tSimMs: number): void {
    this.endMs = tSimMs;
    const now = layersOf(this.rolloutEngine, state, this.layers);
    for (const [i, value] of now.entries()) this.peakLayers[i] = Math.max(this.peakLayers[i] ?? -Infinity, value);
    const primary = primaryLog(state);
    if (primary > this.peakPrimary) {
      this.peakPrimary = primary;
      this.peakPrimaryMs = tSimMs;
    }
    if (this.raceMs === null && this.raceTarget !== undefined && primary >= this.raceTarget) this.raceMs = tSimMs;
  }
  override onAction(): void {}
  override onClick(): void {}
  override finalize(state: GameState, tSimMs: number): BalanceReport {
    this.endMs = tSimMs;
    return {
      meta: { botId: "", params: DEFAULT_HARNESS_PARAMS, generatedAt: "", droppedIntents: 0, validationErrors: state.stats.validationErrors },
      milestones: [],
      series: [],
      decadeTimes: [],
      deadTime: { totalMs: 0, windows: [] },
      decisionDensity: [],
      purchaseRotation: { switches: 0, perHour: 0 },
      prestigeCycles: [],
      clicks: { count: 0, lastMs: null },
      actionsCount: {},
      actions: [],
    };
  }
}

/** The outcome of a state that is not played on (a horizon of zero). */
function outcomeNow(engine: Engine, state: GameState, layers: Prestige[], raceTarget: number | undefined): RolloutOutcome {
  const primary = primaryLog(state);
  return { endMs: 0, layers: layersOf(engine, state, layers), raceMs: raceTarget === undefined || primary >= raceTarget ? 0 : null, primary };
}

/**
 * Plays `first` on a copy of the state, then the routine (or the continuation)
 * to the horizon, and reads the outcome (see `RolloutOutcome`): the layers and
 * the primary at their peak over the rollout, so a reset right before the
 * horizon (a Carry, a prestige) does not hide what the run held, and the
 * race of the primary. Coarse ticks: `openTickMs` with the page open,
 * `closedTickMs` with the page closed, and a closed stretch is jumped in one
 * go. Deterministic.
 */
export function rollout(input: RolloutInput): RolloutOutcome {
  const { engine, tSimMs: t0, layers, routine, moves, raceTarget } = input;
  const copy = structuredClone(input.state);
  // Copy the habits: a hypothetical purchase must affect this continuation,
  // never the real planner or another candidate's rollout.
  const adopted = routine.shopCodes === undefined ? undefined : new Set(routine.shopCodes);
  for (const intent of input.first) if (applyBotIntent(copy, engine, intent, t0, moves) && intent.kind === "buyUpgrade") adopted?.add(intent.code);
  if (input.spendAfter && input.mode !== "save")
    for (const intent of reservePurchases(copy, engine, producerIntents(copy, engine, routine.producerCurrency, input.mode), input.reservation))
      applyBotIntent(copy, engine, intent, t0, moves);
  if (input.horizonMs <= 0) return outcomeNow(engine, copy, layers, raceTarget);

  // The routine prestiges the layers up to `topLayer` by rate, never the ones above.
  const others: Record<string, CalibrationPrestigeRule> = {};
  for (const prestige of layers.slice(1, input.topLayer + 1)) others[prestige.code] = { kind: "rate" };
  const inner =
    input.continuation ??
    withUpgradeReservation(
      createRunPolicy(
        {
          visitMs: MINUTE_MS,
          prestigeCode: layers[0]?.code ?? "",
          prestigeRule: { kind: "rate" },
          movePriority: routine.movePriority,
          producerCurrency: routine.producerCurrency,
          presence: routine.presence,
          automation: routine.automation,
          producerMode: input.mode,
          otherPrestiges: others,
          shopFallback: routine.shopOrder ? "none" : "cheapest",
          fallbackCodes: adopted,
        },
        routine.shopOrder ?? [],
        moves,
      ),
      input.reservation,
      moves,
      routine.presence,
      (code) => adopted?.add(code),
    );

  const presence = routine.presence;
  const collector = new RolloutCollector(engine, layers, raceTarget);
  runBalanceSim({
    state: copy,
    engine,
    moves,
    clickable: input.clickable,
    collector,
    bot: { id: "rollout", decide: (ctx) => inner.decide({ ...ctx, tSimMs: t0 + ctx.tSimMs }) },
    ...(presence && {
      canTap: (t: number) => canTapAt(presence, t0 + t),
      jumpTo: (t: number) => (isOpen(presence, t0 + t) ? undefined : nextOpenAt(presence, t0 + t) - t0),
    }),
    tickLengthAt: (t: number) => (presence && !isOpen(presence, t0 + t) ? input.closedTickMs : input.openTickMs),
    params: { durationMs: input.horizonMs, tickLengthMs: input.openTickMs, decisionIntervalMs: MINUTE_MS, sampleIntervalMs: MINUTE_MS },
    redecideAfterMoves: true,
  });

  const end = outcomeNow(engine, copy, layers, raceTarget);
  const primary = Math.max(end.primary, collector.peakPrimary);
  const raceMs =
    raceTarget === undefined
      ? end.primary > collector.peakPrimary
        ? collector.endMs
        : collector.peakPrimaryMs
      : (collector.raceMs ?? (end.primary >= raceTarget ? collector.endMs : null));
  return { endMs: collector.endMs, layers: end.layers.map((value, i) => Math.max(value, collector.peakLayers[i] ?? -Infinity)), raceMs, primary };
}
