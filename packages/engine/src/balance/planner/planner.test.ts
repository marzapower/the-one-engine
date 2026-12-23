import { describe, expect, it } from "vitest";

import { silentLogger } from "../../core/di/defaults";
import { Engine } from "../../core/engine";
import type { Currency, Prestige, Producer, Upgrade } from "../../models/base";
import { ScaleOn, ScalingMethod } from "../../models/base";
import { N, NR } from "../../nums";
import { createInitialState } from "../../state";
import type { GameState } from "../../state";
import { MockTimeProvider } from "../../testing/MockTimeProvider";
import type { PresenceProfile } from "../calibration/presence";
import type { ResolvedClickable } from "../definition";
import { runBalanceSim } from "../harness";
import type { GameMove } from "../types";
import { candidateIntents, candidateKey, enumerateCandidates } from "./candidates";
import { compareOutcomes, layersOf, prestigeLayers, primaryLog, progressCodes, progressValue, runElapsedMs } from "./goals";
import { createPlannerPolicy, describeDecision, ledgerSummary } from "./planner-policy";
import { rollout } from "./rollout";
import type { PlannerOptions, RolloutOutcome } from "./types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TICK = MINUTE;

const linear = (base: number, coeff: number, scaleOn = ScaleOn.self) => ({ base: NR(base), coeff: NR(coeff), func: ScalingMethod.Linear, scaleOn });
const geometric = (base: number, coeff: number) => ({ base: NR(base), coeff: NR(coeff), func: ScalingMethod.Geometric, scaleOn: ScaleOn.self });

interface GameOptions {
  /** Primary needed for one unit of prestige currency (linear gain). Default 1200. */
  unitAt?: number;
  /** The prestige multiplies p1's output by (1 + earned). Default false. */
  passive?: boolean;
  /** p1 is reset by the prestige. Default true. */
  resetProducer?: boolean;
  /** Cost of p1's first unit (linear, +1 per unit). Default 5. */
  producerCost?: number;
  /** Cap on p1 units. */
  producerMax?: number;
  /** A second producer feeding p1 (a chain). Default false. */
  chain?: boolean;
  /** Cost of the two prestige-currency upgrades. Default 2 each. */
  multCost?: number;
  gainCost?: number;
  /** A second prestige above the first: resets the prestige currency (amount and earned), pays 1 unit per 4 earned. */
  layer2?: boolean;
  /** The second prestige multiplies p1's output by (1 + 10 · ascension earned). Default false. */
  layer2Passive?: boolean;
}

/** A small game: p1 → primary, a prestige paid by the primary, two shop upgrades (production ×2, gain ×2) and, optionally, a chain and a second layer. */
function makeGame(opts: GameOptions = {}): GameState {
  const unitAt = opts.unitAt ?? 1200;
  const resets = (opts.resetProducer ?? true) ? ["convert"] : [];
  const primary: Currency = { code: "primary", name: "Primary", primary: true, amount: NR(0), persecDelta: NR(0), resetsOn: ["convert"] };
  const prestigeCurrency: Currency = {
    code: "prestige",
    name: "Prestige",
    amount: NR(0),
    earned: NR(0),
    gainMult: NR(1),
    ...(opts.layer2 && { resetsOn: ["ascend"], resetsEarnedOn: ["ascend"] }),
  };
  const p1: Producer = {
    code: "p1",
    name: "Producer",
    currencyCode: "primary",
    amount: NR(0),
    bought: NR(0),
    resetsOn: resets,
    produces: [{ code: "primary", persec: NR(1) }],
    scaling: linear(opts.producerCost ?? 5, 1),
    ...(opts.producerMax !== undefined && { max: NR(opts.producerMax) }),
  };
  const producers: Producer[] = [p1];
  if (opts.chain) {
    producers.push({
      code: "p2",
      name: "Feeder",
      currencyCode: "primary",
      amount: NR(0),
      bought: NR(0),
      resetsOn: resets,
      produces: [{ code: "p1", persec: NR(0.1) }],
      scaling: linear(100, 20),
    });
  }
  const uMult: Upgrade = {
    code: "u-mult",
    name: "Mult",
    currencyCode: "prestige",
    amount: NR(0),
    bought: NR(0),
    scaling: linear(opts.multCost ?? 2, 0),
    max: NR(5),
    effects: [{ stage: 0, target: { kind: "producer", code: "p1", path: "produces.*.persec" }, type: "mult", func: geometric(1, 2) }],
  };
  const uGain: Upgrade = {
    code: "u-gain",
    name: "Gain",
    currencyCode: "prestige",
    amount: NR(0),
    bought: NR(0),
    scaling: linear(opts.gainCost ?? 2, 0),
    max: NR(5),
    effects: [{ stage: 0, target: { kind: "currency", code: "prestige", path: "gainMult" }, type: "mult", func: geometric(1, 2) }],
  };
  const convert: Prestige = {
    code: "convert",
    currencyCode: "prestige",
    source: { kind: "currency", code: "primary", path: "amount" },
    target: { kind: "currency", code: "prestige", path: "amount" },
    func: linear(0, 1 / unitAt),
    effects: opts.passive ? [{ stage: 0, target: { kind: "producer", code: "p1", path: "produces.*.persec" }, type: "mult", func: linear(1, 1, ScaleOn.other) }] : [],
  };
  const prestiges: Prestige[] = [convert];
  const currencies: Currency[] = [primary, prestigeCurrency];
  if (opts.layer2) {
    currencies.push({ code: "ascension", name: "Ascension", amount: NR(0), earned: NR(0) });
    prestiges.push({
      code: "ascend",
      currencyCode: "ascension",
      source: { kind: "currency", code: "prestige", path: "earned" },
      target: { kind: "currency", code: "ascension", path: "amount" },
      func: linear(0, 0.25),
      effects: opts.layer2Passive ? [{ stage: 0, target: { kind: "producer", code: "p1", path: "produces.*.persec" }, type: "mult", func: linear(1, 10, ScaleOn.other) }] : [],
    });
  }
  return { ...createInitialState(), producers, currencies, upgrades: [uMult, uGain], prestiges };
}

const CLICK: ResolvedClickable = { currencyCode: "primary", gain: 1, cooldownMs: 1000 };
const makeEngine = (): Engine => new Engine(TICK, { time: new MockTimeProvider(TICK), logger: silentLogger });

const set = (state: GameState, kind: "currency" | "producer" | "upgrade", code: string, field: "amount" | "bought" | "earned", value: number): void => {
  const list = kind === "currency" ? state.currencies : kind === "producer" ? state.producers : state.upgrades;
  const entity = list.find((e) => e.code === code) as Record<string, unknown> | undefined;
  if (!entity) throw new Error(`${kind} ${code}`);
  entity[field] = NR(value);
};
const amountOf = (state: GameState, code: string): number =>
  N(state.currencies.find((c) => c.code === code)?.amount ?? state.producers.find((p) => p.code === code)?.amount ?? 0).toNumber();
const earnedOf = (state: GameState, code: string): number => N(state.currencies.find((c) => c.code === code)?.earned ?? 0).toNumber();

/** A game with one producer (kept at 1 unit) played for 20 minutes: primary 1200, the prestige pays its first unit, the run rate is steady (the rate rule stays quiet). `before` edits the state before the run. */
function steadyRun(opts: GameOptions, before?: (state: GameState) => void): GameState {
  const state = makeGame({ producerMax: 1, ...opts });
  set(state, "producer", "p1", "amount", 1);
  set(state, "producer", "p1", "bought", 1);
  before?.(state);
  makeEngine().advance(state, 20 * MINUTE);
  expect(amountOf(state, "primary")).toBe(1200);
  return state;
}

const BASE_OPTIONS: PlannerOptions = {
  producerCurrency: "primary",
  movePriority: [],
  minHorizonMs: 2 * HOUR,
  maxHorizonMs: 6 * HOUR,
  rolloutTickMs: TICK,
  closedTickMs: TICK,
  significance: { raceMs: 0, primaryDecades: 0 },
};

function planner(options: Partial<PlannerOptions> = {}, moves: GameMove[] = []) {
  return createPlannerPolicy({ makeEngine, moves, clickable: CLICK, options: { ...BASE_OPTIONS, ...options } });
}

/** Plays `bot` on `state` for `durationMs` with 60 s ticks and a decision every minute. */
function play(state: GameState, bot: ReturnType<typeof planner>, durationMs: number, moves: GameMove[] = []) {
  const engine = makeEngine();
  return runBalanceSim({
    state,
    engine,
    bot,
    moves,
    clickable: CLICK,
    redecideAfterMoves: true,
    params: { durationMs, tickLengthMs: TICK, decisionIntervalMs: MINUTE, sampleIntervalMs: MINUTE },
  });
}

const outcomeOf = (bot: ReturnType<typeof planner>, step: number, key: string): RolloutOutcome | undefined =>
  bot.ledger[step - 1]?.evaluated.find((e) => candidateKey(e.candidate) === key)?.outcome;
/** The top-layer entry of an outcome as whole units of currency. */
const top = (outcome: RolloutOutcome | undefined): number => Math.round(progressValue(outcome!.layers[0]!));

describe("goals", () => {
  it("orders the layers by the reset relations and keeps the definition order otherwise", () => {
    const two = makeGame({ layer2: true });
    expect(prestigeLayers(two).map((p) => p.code)).toEqual(["convert", "ascend"]);
    const reversed = { ...two, prestiges: [...two.prestiges].reverse() };
    expect(prestigeLayers(reversed).map((p) => p.code)).toEqual(["convert", "ascend"]);
    expect(prestigeLayers(makeGame()).map((p) => p.code)).toEqual(["convert"]);
    expect(progressCodes(two, prestigeLayers(two))).toEqual(["ascension", "prestige", "primary"]);
  });

  it("reads the layers from the top down, what a prestige would pay included, and the primary in decades", () => {
    const state = makeGame({ layer2: true });
    const engine = makeEngine();
    const layers = prestigeLayers(state);
    set(state, "currency", "primary", "amount", 2400);
    set(state, "currency", "prestige", "earned", 4);
    set(state, "currency", "ascension", "earned", 1);
    // convert pays 2 now (2400 / 1200), ascend pays 1 (4 / 4): log10(1 + earned + pending) per layer.
    expect(layersOf(engine, state, layers).map((v) => Math.round(progressValue(v)))).toEqual([2, 6]);
    expect(primaryLog(state)).toBe(Math.log10(2400));
    set(state, "currency", "primary", "amount", 0);
    expect(layersOf(engine, state, layers).map((v) => Math.round(progressValue(v)))).toEqual([2, 4]);
    expect(primaryLog(state)).toBe(-1);
    expect(runElapsedMs(state, layers[0])).toBe(0);
    engine.advance(state, 3 * MINUTE);
    expect(runElapsedMs(state, layers[0])).toBe(3 * MINUTE);
  });

  it("compares outcomes: the layers, then the race, then the primary peak, then a tie", () => {
    const at = (layers: number[], raceMs: number | null = null, primary = 0): RolloutOutcome => ({ endMs: 0, layers, raceMs, primary });
    expect(compareOutcomes(at([1, 2]), at([1, 3]))).toBeGreaterThan(0);
    expect(compareOutcomes(at([2, 0]), at([1, 9]))).toBeLessThan(0);
    expect(compareOutcomes(at([1]), at([1, 1]))).toBeGreaterThan(0);
    expect(compareOutcomes(at([1], 5), at([1], 9))).toBeLessThan(0);
    expect(compareOutcomes(at([1], null), at([1], 9))).toBeGreaterThan(0);
    expect(compareOutcomes(at([1], 5, 3), at([1], 5, 4))).toBeGreaterThan(0);
    expect(compareOutcomes(at([1], 5, 4), at([1], 5, 4))).toBe(0);
  });
});

describe("candidates", () => {
  it("lists paying prestiges, ready moves, purchases or savings targets, and spending modes", () => {
    const state = makeGame();
    const engine = makeEngine();
    const move: GameMove = { code: "m", ready: (s) => amountOf(s, "primary") >= 10, apply: () => true };
    const opts = { shopCodes: new Set<string>(), moveCodes: ["m"] };
    expect(enumerateCandidates(engine, state, [move], opts).map(candidateKey)).toEqual([
      "save-upgrade:u-mult",
      "save-upgrade:u-gain",
      "mode:all",
      "mode:top",
      "mode:top-unlocked",
      "mode:save",
    ]);
    set(state, "currency", "primary", "amount", 1200);
    set(state, "currency", "prestige", "amount", 2);
    expect(enumerateCandidates(engine, state, [move], opts).map(candidateKey)).toEqual([
      "prestige:convert",
      "move:m",
      "upgrade:u-mult",
      "upgrade:u-gain",
      "mode:all",
      "mode:top",
      "mode:top-unlocked",
      "mode:save",
    ]);
    expect(enumerateCandidates(engine, state, [move], { ...opts, shopCodes: new Set(["u-gain"]) }).map(candidateKey)).not.toContain("upgrade:u-gain");
    // A move outside the candidate list is never offered, even when ready.
    expect(enumerateCandidates(engine, state, [move], { ...opts, moveCodes: [] }).map(candidateKey)).not.toContain("move:m");
  });

  it("a mode buys its producers now, save buys nothing, the others are one intent", () => {
    const state = makeGame({ chain: true });
    const engine = makeEngine();
    set(state, "currency", "primary", "amount", 200);
    expect(candidateIntents(engine, state, { kind: "mode", mode: "all" }, "primary")).toEqual([
      { kind: "buyProducer", code: "p2", amount: 1 },
      { kind: "buyProducer", code: "p1", amount: 10 },
    ]);
    expect(candidateIntents(engine, state, { kind: "mode", mode: "top" }, "primary")).toEqual([{ kind: "buyProducer", code: "p2", amount: 1 }]);
    expect(candidateIntents(engine, state, { kind: "mode", mode: "save" }, "primary")).toEqual([]);
    expect(candidateIntents(engine, state, { kind: "prestige", code: "convert" }, "primary")).toEqual([{ kind: "prestige", code: "convert" }]);
    expect(candidateIntents(engine, state, { kind: "upgrade", code: "u-gain" }, "primary")).toEqual([{ kind: "buyUpgrade", code: "u-gain" }]);
    expect(candidateIntents(engine, state, { kind: "move", code: "m" }, "primary")).toEqual([{ kind: "move", code: "m" }]);
  });
});

describe("rollout", () => {
  const routine = { producerCurrency: "primary", movePriority: [] };

  it("applies the first intents on a copy, never on the state, and reads the progress at the horizon", () => {
    const state = steadyRun({});
    const engine = makeEngine();
    const layers = prestigeLayers(state);
    const base = {
      engine,
      state,
      tSimMs: 20 * MINUTE,
      horizonMs: 2 * HOUR,
      mode: "all" as const,
      layers,
      topLayer: 0,
      routine,
      moves: [],
      clickable: CLICK,
      openTickMs: TICK,
      closedTickMs: TICK,
    };
    const waited = rollout({ ...base, first: [] });
    // Two more hours at 1/s: 8400 primary, the prestige would pay 7; the steady rate never fires the rate rule. The race to 120 000 is lost.
    expect(waited.endMs).toBe(2 * HOUR);
    expect(top(waited)).toBe(7);
    expect(waited.primary).toBeCloseTo(Math.log10(8400), 9);
    // Without a target the race is to its own peak, reached at the end; against the baseline's peak a slower run never gets there.
    expect(waited.raceMs).toBe(2 * HOUR);
    expect(rollout({ ...base, first: [], raceTarget: Math.log10(4800) }).raceMs).toBe(60 * MINUTE);
    expect(rollout({ ...base, first: [], raceTarget: Math.log10(1e9) }).raceMs).toBeNull();
    expect(amountOf(state, "primary")).toBe(1200);
    expect(earnedOf(state, "prestige")).toBe(0);

    const now = rollout({ ...base, first: [{ kind: "prestige", code: "convert" }] });
    // Earned 1 at once; the producer is reset, the taps buy it back (cost 6) and the run restarts.
    expect(top(now)).toBeGreaterThanOrEqual(1);
    expect(top(now)).toBeLessThan(7);
    const none = rollout({ ...base, first: [], horizonMs: 0 });
    expect(top(none)).toBe(1);
    expect(none.primary).toBeCloseTo(Math.log10(1200), 9);
  });

  it("is deterministic", () => {
    const state = makeGame();
    const engine = makeEngine();
    const input = {
      engine,
      state,
      tSimMs: 0,
      horizonMs: HOUR,
      mode: "all" as const,
      layers: prestigeLayers(state),
      topLayer: 0,
      routine,
      moves: [],
      clickable: CLICK,
      openTickMs: TICK,
      closedTickMs: TICK,
      first: [],
    };
    expect(rollout(input)).toEqual(rollout(input));
  });

  it("jumps the closed stretches of the presence in one go, with the closed tick", () => {
    const presence: PresenceProfile = { periodMs: 24 * HOUR, sessions: [{ startMs: 0, durationMs: HOUR, visits: [{ forMs: HOUR, everyMs: 2 * MINUTE }] }] };
    const state = makeGame({ producerMax: 1 });
    set(state, "producer", "p1", "amount", 1);
    const layers = prestigeLayers(state);
    const engine = makeEngine();
    const started = performance.now();
    const outcome = rollout({
      engine,
      state,
      tSimMs: 0,
      horizonMs: 48 * HOUR,
      first: [],
      mode: "all",
      layers,
      topLayer: 0,
      routine: { ...routine, presence },
      moves: [],
      clickable: CLICK,
      openTickMs: TICK,
      closedTickMs: HOUR,
    });
    const elapsed = performance.now() - started;
    // Two days at 1/s with nothing to buy: 172 800 primary, 46 of the 48 hours jumped at a one-hour tick.
    expect(outcome.primary).toBeCloseTo(Math.log10(172_800), 3);
    expect(elapsed).toBeLessThan(2000);
  });

  it("plays the continuation instead of the routine when given", () => {
    const state = makeGame();
    const engine = makeEngine();
    const seen: number[] = [];
    rollout({
      engine,
      state,
      tSimMs: 5 * MINUTE,
      horizonMs: 3 * MINUTE,
      first: [],
      mode: "all",
      layers: prestigeLayers(state),
      topLayer: 0,
      routine,
      moves: [],
      openTickMs: TICK,
      closedTickMs: TICK,
      continuation: {
        id: "spy",
        decide: ({ tSimMs }) => {
          seen.push(tSimMs);
          return [];
        },
      },
    });
    expect(seen).toEqual([6 * MINUTE, 7 * MINUTE, 8 * MINUTE]);
  });
});

describe("planner", () => {
  it("prestiges now when the restart is stronger than the run (passive ×(1+earned), producer kept)", () => {
    const state = steadyRun({ passive: true, resetProducer: false });
    const bot = planner();
    expect(bot.decide({ state, engine: makeEngine(), tSimMs: 20 * MINUTE })).toEqual([{ kind: "prestige", code: "convert" }]);
    const record = bot.ledger[0]!;
    expect(record.horizonMs).toBe(2 * HOUR);
    // Waiting: 8400 primary at the horizon, 7 units pending. Now: 1 earned, then 2/s for two hours: 14 400 primary, 12 pending.
    expect(top(record.baseline)).toBe(7);
    expect(top(outcomeOf(bot, 1, "prestige:convert"))).toBe(13);
    expect(describeDecision(record)).toContain("scelto prestige:convert");
  });

  it("waits when the prestige would throw the run away (producer reset, slow restart)", () => {
    const state = steadyRun({ resetProducer: true, producerCost: 1000 });
    const bot = planner();
    const intents = bot.decide({ state, engine: makeEngine(), tSimMs: 20 * MINUTE });
    expect(intents.map((i) => i.kind)).not.toContain("prestige");
    expect(top(bot.ledger[0]!.baseline)).toBe(7);
    expect(top(outcomeOf(bot, 1, "prestige:convert"))).toBeLessThan(7);
  });

  it("buys a shop upgrade on a clear gain, then as a habit; the continuation never buys what the planner has not chosen", () => {
    const state = steadyRun({ multCost: 1e9 }, (s) => {
      set(s, "currency", "prestige", "amount", 2);
      set(s, "currency", "prestige", "earned", 2);
    });
    const bot = planner();
    const intents = bot.decide({ state, engine: makeEngine(), tSimMs: 20 * MINUTE });
    expect(intents[0]).toEqual({ kind: "buyUpgrade", code: "u-gain" });
    // Gain ×2: 14 units pending at the horizon on top of the 2 earned; the baseline never buys it (not approved yet): 7 + 2.
    expect(top(bot.ledger[0]!.baseline)).toBe(9);
    expect(top(outcomeOf(bot, 1, "upgrade:u-gain"))).toBe(16);
    expect(bot.ledger[0]!.chosen).toEqual({ kind: "upgrade", code: "u-gain" });
    expect([...bot.approved]).toEqual(["u-gain"]);
    // Then it finds the better sequence by itself: cash the 2 units now, the doubled gain included.
    expect(intents[1]).toEqual({ kind: "prestige", code: "convert" });
    expect(top(outcomeOf(bot, 2, "prestige:convert"))).toBeGreaterThan(16);
    expect(ledgerSummary(bot.ledger)["upgrade:u-gain"]).toBeGreaterThanOrEqual(1);
  });

  it("the chosen candidate is never worse than any evaluated one, the run prestiges and spends, and it is deterministic", () => {
    const run = () => {
      const bot = planner({ minHorizonMs: HOUR, maxHorizonMs: HOUR });
      const report = play(makeGame({ resetProducer: false, multCost: 1 }), bot, 90 * MINUTE);
      return { bot, report };
    };
    const a = run();
    const b = run();
    expect(a.report.actions).toEqual(b.report.actions);
    expect(a.report.prestigeCycles.length).toBeGreaterThanOrEqual(2);
    expect(a.report.actionsCount["u-mult"] ?? 0).toBeGreaterThan(0);
    expect(a.bot.stats.visits).toBe(90);
    expect(a.bot.stats.rollouts).toBeGreaterThan(0);
    for (const record of a.bot.ledger) {
      const chosen = record.evaluated.find((e) => e.candidate === record.chosen)!;
      for (const other of record.evaluated) if (other.horizonMs === undefined) expect(compareOutcomes(chosen.outcome, other.outcome)).toBeLessThanOrEqual(0);
    }
  });

  it("answers [] when asked again in the same instant and buys the shop order before anything else", () => {
    const state = makeGame();
    set(state, "currency", "prestige", "amount", 4);
    const bot = planner({ shopOrder: [{ code: "u-gain", level: 1 }] });
    const engine = makeEngine();
    const first = bot.decide({ state, engine, tSimMs: MINUTE });
    expect(first[0]).toEqual({ kind: "buyUpgrade", code: "u-gain" });
    expect(bot.decide({ state, engine, tSimMs: MINUTE })).toEqual([]);
    for (const record of bot.ledger) expect(record.evaluated.map((e) => candidateKey(e.candidate))).not.toContain("upgrade:u-gain");
  });

  it("with a presence it decides only at the visits and automates in the open minutes between them", () => {
    const presence: PresenceProfile = { periodMs: 24 * HOUR, sessions: [{ startMs: HOUR, durationMs: HOUR, visits: [{ forMs: HOUR, everyMs: 10 * MINUTE }] }] };
    const state = makeGame();
    const bot = planner({ presence, automation: { producers: () => new Set(["p1"]) }, minHorizonMs: HOUR, maxHorizonMs: 3 * HOUR });
    const report = play(state, bot, 3 * HOUR);
    expect(report.actions.length).toBeGreaterThan(0);
    for (const action of report.actions) {
      expect(action.tSimMs).toBeGreaterThanOrEqual(HOUR);
      expect(action.tSimMs).toBeLessThanOrEqual(2 * HOUR);
    }
    expect(bot.stats.visits).toBe(6);
    expect(bot.ledger.every((r) => (r.tSimMs - HOUR) % (10 * MINUTE) === 0)).toBe(true);
    const automated = report.actions.filter((a) => (a.tSimMs - HOUR) % (10 * MINUTE) !== 0);
    expect(automated.length).toBeGreaterThan(0);
    expect(automated.every((a) => a.kind === "buyProducer" && a.code === "p1")).toBe(true);
  });

  it("keeps the mode without planning while the candidates do not change (replanEveryVisits)", () => {
    const state = makeGame();
    const bot = planner({ replanEveryVisits: 5, minHorizonMs: HOUR, maxHorizonMs: HOUR });
    play(state, bot, 30 * MINUTE);
    expect(bot.stats.visits).toBe(30);
    expect(bot.stats.plannedVisits).toBeLessThan(bot.stats.visits);
    expect(bot.stats.plannedVisits).toBeGreaterThan(0);
  });

  it("plans the moves of the game: a move that pays is taken as soon as it is worth it", () => {
    // A move the engine knows nothing about: "double" spends 100 primary for a lasting ×2 on p1 (the routine does a ready move at the next visit anyway: see the planner's tie rule).
    const state = makeGame({ resetProducer: false });
    set(state, "currency", "primary", "amount", 150);
    const double: GameMove = {
      code: "double",
      ready: (s) => amountOf(s, "primary") >= 100,
      apply: (s) => {
        const primary = s.currencies.find((c) => c.code === "primary")!;
        const p1 = s.producers.find((p) => p.code === "p1")!;
        primary.amount = NR(N(primary.amount).sub(100));
        p1.produces[0]!.persec = NR(N(p1.produces[0]!.persec).mul(2));
        return true;
      },
    };
    const bot = planner({ movePriority: ["double"], minHorizonMs: HOUR, maxHorizonMs: HOUR }, [double]);
    const report = play(state, bot, 30 * MINUTE, [double]);
    const moves = report.actions.filter((a) => a.kind === "move");
    expect(moves.length).toBeGreaterThan(0);
    // A move the continuation never performs is taken only on a strict gain: here it is one, so it is still taken.
    const lone = planner({ movePriority: ["double"], routineMoves: [], minHorizonMs: HOUR, maxHorizonMs: HOUR }, [double]);
    expect(play(makeGame({ resetProducer: false }), lone, 30 * MINUTE, [double]).actions.some((a) => a.kind === "move")).toBe(true);
    // Not at the first visit: with no producer yet, ×2 of nothing loses to the producers the primary buys; a few minutes later it pays.
    expect(moves[0]!.tSimMs).toBeGreaterThan(MINUTE);
    expect(moves[0]!.tSimMs).toBeLessThanOrEqual(10 * MINUTE);
    expect(bot.ledger[0]!.chosen.kind).toBe("mode");
    expect(bot.ledger.some((r) => candidateKey(r.chosen) === "move:double")).toBe(true);
  });

  it("a prestige of a higher layer wins at once when it exceeds its own baseline, and loses when it only resets the layer below", () => {
    const fourEarned = (s: GameState): void => {
      set(s, "currency", "prestige", "earned", 4);
      set(s, "currency", "prestige", "amount", 4);
    };
    const strong = steadyRun({ layer2: true, layer2Passive: true }, fourEarned);
    const bot = planner();
    expect(bot.decide({ state: strong, engine: makeEngine(), tSimMs: 20 * MINUTE })[0]).toEqual({ kind: "prestige", code: "ascend" });
    const ascend = bot.ledger[0]!.evaluated.find((e) => candidateKey(e.candidate) === "prestige:ascend")!;
    expect(ascend.horizonMs).toBe(2 * HOUR);
    expect(top(ascend.outcome)).toBe(1);

    const weak = steadyRun({ layer2: true }, fourEarned);
    const cautious = planner();
    const intents = cautious.decide({ state: weak, engine: makeEngine(), tSimMs: 20 * MINUTE });
    expect(intents).not.toContainEqual({ kind: "prestige", code: "ascend" });
  });

  it("depth 2 plays the planner inside the rollouts and still decides consistently", () => {
    const state = steadyRun({ passive: true, resetProducer: false });
    const bot = planner({ depth: 2, minHorizonMs: 15 * MINUTE, maxHorizonMs: 15 * MINUTE });
    bot.decide({ state, engine: makeEngine(), tSimMs: 20 * MINUTE });
    expect(bot.stats.rollouts).toBeGreaterThan(0);
    expect(bot.ledger.length).toBeGreaterThan(0);
    for (const record of bot.ledger) {
      const chosen = record.evaluated.find((e) => e.candidate === record.chosen)!;
      for (const other of record.evaluated) if (other.horizonMs === undefined) expect(compareOutcomes(chosen.outcome, other.outcome)).toBeLessThanOrEqual(0);
    }
  });

  it("departs from the routine only on a clear gain when asked (significance)", () => {
    const strict = planner({ significance: { raceMs: 10 * MINUTE, primaryDecades: 1 } });
    strict.decide({ state: steadyRun({ passive: true, resetProducer: false }), engine: makeEngine(), tSimMs: 20 * MINUTE });
    // A better layer entry is always a clear gain.
    expect(strict.ledger[0]!.chosen).toEqual({ kind: "prestige", code: "convert" });
    // Nothing to gain on the layers: a hair in the race or the peak is not enough, the baseline stays.
    const cautious = planner({ significance: { raceMs: 10 * MINUTE, primaryDecades: 1 } });
    cautious.decide({ state: steadyRun({}), engine: makeEngine(), tSimMs: 20 * MINUTE });
    expect(cautious.ledger[0]!.chosen).toEqual({ kind: "mode", mode: "all" });
    expect(() => planner({ significance: { raceMs: -1 } })).toThrow(/significance/);
  });

  it("rejects bad options", () => {
    expect(() => planner({ horizonFactor: 0 })).toThrow(/horizonFactor/);
    expect(() => planner({ minHorizonMs: 0 })).toThrow(/minHorizonMs/);
    expect(() => planner({ maxHorizonMs: HOUR, minHorizonMs: 2 * HOUR })).toThrow(/maxHorizonMs/);
    expect(() => planner({ gesturesPerVisit: 0 })).toThrow(/gesturesPerVisit/);
    expect(() => planner({ depth: 3 as 1 | 2 })).toThrow(/depth/);
    expect(() => planner({ replanEveryVisits: 1.5 })).toThrow(/replanEveryVisits/);
  });
});
