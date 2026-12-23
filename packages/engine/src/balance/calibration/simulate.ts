import type { Engine } from "../../core/engine";
import { type Decimal, N } from "../../nums";
import type { GameState } from "../../state";
import type { ResolvedClickable } from "../definition";
import { runBalanceSim } from "../harness";
import { MetricsCollector } from "../metrics";
import type { BotPolicy, GameMove, SimAction } from "../types";
import { canTapAt, isOpen, isVisit, validatePresence } from "./presence";
import { type RunLookahead, type RunPolicyOptions, createRunPolicy } from "./run-policy";
import type { CalibrationCurrencySample, OrderJob, OrderResult, RunRecord, ShopOrder } from "./types";

const SAMPLE_INTERVAL_MS = 60_000;
const HOUR_MS = 3_600_000;

export interface SimulateOrderInput {
  /** Builds a NEW state and engine at every call: nothing is shared between orders. */
  makeSim: () => { state: GameState; engine: Engine };
  moves: (engine: Engine) => GameMove[];
  policy: RunPolicyOptions;
  job: OrderJob;
  horizonMs: number;
  /** Amounts of earned prestige currency whose first-reached time is recorded. */
  milestones: number[];
  tickLengthMs: number;
  clickable?: ResolvedClickable;
  /**
   * Labels of the run phases that hold in a state (e.g. "Carry 2", "E5"). The
   * first time each label holds in a run is recorded, from the run start, at
   * every sample and after every action: it shows where a run spends its time.
   */
  runMarks?: (state: GameState) => string[];
  /**
   * Engine tick while the page is closed (a presence only), like the game's
   * offline recovery: default 60 000 ms, one per sampling minute (production
   * only, no gestures happen there). Pass `tickLengthMs` for the exact run.
   */
  closedTickMs?: number;
  /** Engine tick of the `bestRate` look-ahead copy (default 10 000 ms): it only needs the gain at each visit. */
  lookaheadTickMs?: number;
  /**
   * The bot that plays the order instead of the run routine (`createRunPolicy`):
   * e.g. the planner (`balance/planner`). It receives the same moves and the
   * order of the job; the collector and the stop rule stay the same.
   */
  makeBot?: (ctx: { policy: RunPolicyOptions; order: ShopOrder; moves: GameMove[]; makeSim: () => { state: GameState; engine: Engine } }) => BotPolicy;
}

/**
 * Collector that, besides the usual report, keeps what a calibration needs:
 * the shop purchases, the runs (prestige to prestige) and the first time the
 * earned prestige currency reaches each milestone, including income in an open run.
 */
class CalibrationCollector extends MetricsCollector {
  readonly purchases: OrderResult["purchases"] = [];
  readonly runs: RunRecord[] = [];
  readonly milestoneTimes: Record<string, number | null> = {};
  readonly currencySeries: CalibrationCurrencySample[] = [];
  readonly currencySeriesIssues: string[] = [];
  private lastRunEndMs = 0;
  private lastEarned: Decimal;
  private totalEarned = N(0);
  private prestigeEarned = N(0);
  private runStartTotal = N(0);
  private epoch = 0;
  private lastSampleMs = 0;
  /** Marks of the run in progress: ms from its start. */
  private marks: Record<string, number> = {};

  constructor(
    engine: Engine,
    private readonly prestigeCurrencyCode: string,
    private readonly prestigeCode: string,
    private readonly targets: number[],
    initialState: GameState,
    private readonly runMarks?: (state: GameState) => string[],
  ) {
    super(engine);
    this.lastEarned = N(this.currency(initialState).earned ?? 0);
    for (const milestone of targets) this.milestoneTimes[String(milestone)] = null;
    this.captureCurrency(initialState, 0);
    this.noteMilestones(this.earned(initialState), 0);
    this.noteMarks(initialState, 0);
  }

  /** The run still open, when marks are recorded. */
  get openRun(): OrderResult["openRun"] {
    return this.runMarks ? { startMs: this.lastRunEndMs, marks: this.marks } : undefined;
  }

  get endedAtMs(): number {
    return this.lastSampleMs;
  }

  get allMilestonesReached(): boolean {
    return this.targets.every((m) => this.milestoneTimes[String(m)] !== null);
  }

  override onSample(state: GameState, tSimMs: number): void {
    super.onSample(state, tSimMs);
    this.lastSampleMs = tSimMs;
    this.captureCurrency(state, tSimMs);
    this.noteMilestones(this.earned(state), tSimMs);
    this.noteMarks(state, tSimMs);
  }

  override onAction(action: SimAction, state: GameState): void {
    super.onAction(action, state);
    const currency = this.currency(state);
    const higherReset =
      action.kind === "prestige" && action.code !== this.prestigeCode && ((currency.resetsOn ?? []).includes(action.code) || (currency.resetsEarnedOn ?? []).includes(action.code));
    if (higherReset) {
      this.epoch++;
      if (currency.resetsEarnedOn?.includes(action.code)) this.lastEarned = N(0);
    }
    if (action.kind === "prestige" && action.code === this.prestigeCode) this.prestigeEarned = this.prestigeEarned.add(N(action.gain));
    this.captureCurrency(state, action.tSimMs);
    if (higherReset) {
      // An upper reset abandons the open lower run; it is not a completed
      // lower prestige and must not contaminate the next run's gain/marks.
      this.lastRunEndMs = action.tSimMs;
      this.runStartTotal = this.totalEarned;
      this.marks = {};
    }
    if (action.kind === "buyUpgrade") {
      const upgrade = state.upgrades.find((u) => u.code === action.code);
      this.purchases.push({ code: action.code, level: upgrade ? N(upgrade.bought).toNumber() : 0, tSimMs: action.tSimMs });
    } else if (action.kind === "prestige" && action.code === this.prestigeCode) {
      const earned = this.earned(state);
      const gain = this.totalEarned.sub(this.runStartTotal).toNumber();
      const prestigeGain = N(action.gain).toNumber();
      const durationMs = action.tSimMs - this.lastRunEndMs;
      this.runs.push({
        index: this.runs.length + 1,
        startMs: this.lastRunEndMs,
        endMs: action.tSimMs,
        gain,
        epoch: this.epoch,
        prestigeGain,
        otherGain: this.totalEarned.sub(this.runStartTotal).sub(N(action.gain)).toNumber(),
        ratePerHour: durationMs > 0 ? gain / (durationMs / HOUR_MS) : 0,
        ...(this.runMarks && { marks: this.marks }),
      });
      this.lastRunEndMs = action.tSimMs;
      this.runStartTotal = this.totalEarned;
      this.marks = {};
      this.noteMilestones(earned, action.tSimMs);
    }
    this.noteMarks(state, action.tSimMs);
  }

  /** Final observation includes actions at the last sample, even for a zero-length run. */
  captureCurrency(state: GameState, tSimMs: number): void {
    const currency = this.currency(state);
    // Engine-internal autoPrestige does not emit a harness action. Reject the
    // cumulative series even before that upgrade is owned: it may be bought
    // later, then reset/re-earn between observations. Recheck dynamic content.
    const affected = new Set([this.prestigeCode, ...(currency.resetsOn ?? []), ...(currency.resetsEarnedOn ?? [])]);
    for (const upgrade of state.upgrades) {
      for (const behavior of upgrade.behaviors ?? []) {
        if (behavior.kind === "autoPrestige" && affected.has(behavior.prestigeCode)) {
          this.noteIssue(`automatic prestige "${behavior.prestigeCode}" can change tracked earnings between observations`);
        }
      }
    }
    const earned = N(currency.earned ?? 0);
    if (earned.lt(this.lastEarned)) {
      this.noteIssue("earned counter decreased without an observed higher-prestige reset");
      this.epoch++;
      this.lastEarned = N(0);
    }
    this.totalEarned = this.totalEarned.add(earned.sub(this.lastEarned));
    this.lastEarned = earned;
    const sample: CalibrationCurrencySample = {
      tSimMs,
      epoch: this.epoch,
      amount: N(currency.amount).toString(),
      earned: earned.toString(),
      totalEarned: this.totalEarned.toString(),
      prestigeEarned: this.prestigeEarned.toString(),
      otherEarned: this.totalEarned.sub(this.prestigeEarned).toString(),
    };
    const previous = this.currencySeries.at(-1);
    if (previous?.tSimMs === tSimMs) this.currencySeries[this.currencySeries.length - 1] = sample;
    else this.currencySeries.push(sample);
  }

  private noteIssue(issue: string): void {
    if (!this.currencySeriesIssues.includes(issue)) this.currencySeriesIssues.push(issue);
  }

  private currency(state: GameState) {
    const currency = state.currencies.find((c) => c.code === this.prestigeCurrencyCode);
    if (!currency) throw new Error(`prestige currency "${this.prestigeCurrencyCode}" not found`);
    return currency;
  }

  private earned(state: GameState): number {
    const currency = this.currency(state);
    // A currency starts without `earned` until the engine credits it: that is 0, never the spendable `amount`.
    return N(currency.earned ?? 0).toNumber();
  }

  private noteMarks(state: GameState, tSimMs: number): void {
    if (!this.runMarks) return;
    for (const label of this.runMarks(state)) if (!(label in this.marks)) this.marks[label] = tSimMs - this.lastRunEndMs;
  }

  private noteMilestones(earned: number, tSimMs: number): void {
    for (const milestone of this.targets) {
      const key = String(milestone);
      if (this.milestoneTimes[key] === null && earned >= milestone) this.milestoneTimes[key] = tSimMs;
    }
  }
}

/** Plays one purchase order on a fresh game and returns its runs, purchases and milestone times. Deterministic. */
export function simulateOrder(input: SimulateOrderInput): OrderResult {
  const { policy, job, horizonMs } = input;
  const presence = policy.presence;
  if (presence) {
    validatePresence(presence); // `visitMs` is ignored with a presence
  } else if (policy.visitMs <= 0 || policy.visitMs % SAMPLE_INTERVAL_MS !== 0) {
    throw new Error(`visitMs must be a positive multiple of ${SAMPLE_INTERVAL_MS} ms, got ${policy.visitMs}`);
  }

  const { state, engine } = input.makeSim();
  const prestige = state.prestiges.find((p) => p.code === policy.prestigeCode);
  if (!prestige) throw new Error(`unknown prestige "${policy.prestigeCode}"`);

  const collector = new CalibrationCollector(engine, prestige.currencyCode, prestige.code, input.milestones, state, input.runMarks);
  const moves = input.moves(engine);
  const decisionIntervalMs = presence ? SAMPLE_INTERVAL_MS : policy.visitMs;
  const tickLengthMs = input.tickLengthMs;
  const closedTickMs = input.closedTickMs ?? SAMPLE_INTERVAL_MS;
  const lookaheadTickMs = input.lookaheadTickMs ?? 10_000;
  /** Closed minutes (the sessions are minute-aligned) advance at `closedTickMs`. */
  const tickLengthAt = (t: number): number | undefined => (presence && !isOpen(presence, t) ? closedTickMs : undefined);
  /** `bestRate`: the same run on a copy, with its own engine, never prestiging; visits reported in absolute time. */
  const lookahead: RunLookahead = (from, t0, durationMs, onVisit) => {
    const fork = input.makeSim().engine;
    const copy = structuredClone(from);
    const inner = createRunPolicy({ ...policy, prestigeRule: { kind: "target", minGain: Infinity } }, job.order, moves);
    runBalanceSim({
      state: copy,
      engine: fork,
      bot: {
        id: "calibration-lookahead",
        decide: (ctx) => {
          const t = t0 + ctx.tSimMs;
          if (!presence || isVisit(presence, t)) onVisit(copy, fork, t);
          return inner.decide({ ...ctx, tSimMs: t });
        },
      },
      clickable: input.clickable,
      ...(presence && { canTap: (t: number) => canTapAt(presence, t0 + t) }),
      tickLengthAt: (t: number) => tickLengthAt(t0 + t) ?? lookaheadTickMs,
      moves,
      params: { durationMs, tickLengthMs, decisionIntervalMs, sampleIntervalMs: SAMPLE_INTERVAL_MS },
      redecideAfterMoves: true,
    });
  };
  const bot = input.makeBot
    ? input.makeBot({ policy, order: job.order, moves, makeSim: input.makeSim })
    : createRunPolicy(policy, job.order, moves, policy.prestigeRule.kind === "bestRate" ? lookahead : undefined);

  runBalanceSim({
    state,
    engine,
    bot,
    collector,
    clickable: input.clickable,
    // The player taps on a visit and in the minute after it (the harness taps before deciding).
    ...(presence && { canTap: (t: number) => canTapAt(presence, t), tickLengthAt }),
    moves,
    params: { durationMs: horizonMs, tickLengthMs, decisionIntervalMs, sampleIntervalMs: SAMPLE_INTERVAL_MS },
    redecideAfterMoves: true,
    shouldStop: () => collector.purchases.length >= job.order.length && collector.allMilestonesReached,
  });

  collector.captureCurrency(state, collector.endedAtMs);

  const blocked = collector.purchases.length < job.order.length ? job.order[collector.purchases.length] : undefined;
  return {
    ...job,
    purchases: collector.purchases,
    runs: collector.runs,
    milestoneTimes: collector.milestoneTimes,
    ...(blocked && { blockedAt: { ...blocked } }),
    horizonMs,
    endedAtMs: collector.endedAtMs,
    currencySeries: collector.currencySeries,
    currencySeriesIssues: collector.currencySeriesIssues,
    ...(collector.openRun && { openRun: collector.openRun }),
  };
}

/**
 * Latest observed currency state at or before tSimMs, with its actual sample
 * time. Never interpolates or extrapolates, and refuses legacy/flagged series.
 */
export function currencySampleAt(result: OrderResult, tSimMs: number): CalibrationCurrencySample | undefined {
  if (!Number.isFinite(tSimMs) || tSimMs < 0 || tSimMs > result.endedAtMs || result.currencySeriesIssues?.length) return undefined;
  const series = result.currencySeries;
  if (!series?.length) return undefined;
  let lo = 0;
  let hi = series.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (series[mid]!.tSimMs <= tSimMs) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? series[lo - 1] : undefined;
}
