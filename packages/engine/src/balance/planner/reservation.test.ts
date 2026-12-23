import { describe, expect, it } from "vitest";

import { silentLogger } from "../../core/di/defaults";
import { Engine } from "../../core/engine";
import { ScaleOn, ScalingMethod } from "../../models/base";
import { N, NR } from "../../nums";
import { type GameState, createInitialState } from "../../state";
import { MockTimeProvider } from "../../testing/MockTimeProvider";
import { createRunPolicy, producerIntents } from "../calibration/run-policy";
import { runBalanceSim } from "../harness";
import { prestigeLayers } from "./goals";
import { createPlannerPolicy } from "./planner-policy";
import { activeReservation, reservePurchases, withUpgradeReservation } from "./reservation";
import { rollout } from "./rollout";

const MINUTE = 60_000;
const linear = (base: number, coeff = 0) => ({ base: NR(base), coeff: NR(coeff), func: ScalingMethod.Linear, scaleOn: ScaleOn.self });
const engine = () => new Engine(1000, { time: new MockTimeProvider(1000), logger: silentLogger });

/** Small purchases consume each minute's income; saving buys a permanent ×100. */
function game(): GameState {
  return {
    ...createInitialState(),
    currencies: [
      { code: "primary", name: "Primary", primary: true, amount: NR(0) },
      { code: "token", name: "Tokens", amount: NR(50), earned: NR(50) },
      { code: "extra", name: "Extra", amount: NR(5) },
    ],
    producers: [
      {
        code: "p",
        name: "Producer",
        currencyCode: "primary",
        scaling: linear(10),
        amount: NR(1),
        bought: NR(1),
        max: NR(1),
        produces: [
          { code: "primary", persec: NR(1) },
          { code: "token", persec: NR(1) },
        ],
      },
    ],
    prestiges: [
      {
        code: "convert",
        currencyCode: "token",
        source: { kind: "currency", code: "primary", path: "amount" },
        target: { kind: "currency", code: "token", path: "amount" },
        func: linear(0, 1e-99),
        effects: [],
      },
    ],
    upgrades: [
      {
        code: "small",
        name: "Small",
        currencyCode: "token",
        amount: NR(0),
        bought: NR(0),
        scaling: linear(20),
        effects: [
          {
            stage: 0,
            target: { kind: "producer", code: "p", path: "produces.0.persec" },
            type: "mult",
            func: { ...linear(1), func: ScalingMethod.Geometric, coeff: NR(1.01) },
          },
        ],
      },
      {
        code: "large",
        name: "Large",
        currencyCode: "token",
        amount: NR(0),
        bought: NR(0),
        max: NR(1),
        scaling: linear(120),
        effects: [
          {
            stage: 0,
            target: { kind: "producer", code: "p", path: "produces.0.persec" },
            type: "mult",
            func: { ...linear(1), func: ScalingMethod.Geometric, coeff: NR(100) },
          },
        ],
      },
    ],
  };
}

describe("saving strategies", () => {
  it("continues buying later levels after an immediate or saved first purchase without leaking habits between rollouts", () => {
    const state = game();
    state.upgrades[1]!.max = NR(3);
    const habits = new Set<string>();
    const base = {
      engine: engine(),
      state,
      tSimMs: 0,
      horizonMs: 5 * MINUTE,
      mode: "all" as const,
      layers: prestigeLayers(state),
      topLayer: 0,
      routine: { producerCurrency: "primary", movePriority: [], shopCodes: habits },
      moves: [],
      openTickMs: 1000,
      closedTickMs: 1000,
    };
    const saved = rollout({ ...base, first: [], reservation: { code: "large", level: 1 } });
    // 120 s at ×1, 120 s at ×100, 60 s at ×10000: levels bought at 120 s and 240 s.
    expect(10 ** saved.primary).toBeCloseTo(612120, 3);
    state.currencies[1]!.amount = NR(170);
    const immediate = rollout({ ...base, first: [{ kind: "buyUpgrade", code: "large" }] });
    // First level at t=0, then at 120 s and 240 s. The same habit now applies.
    expect(10 ** immediate.primary).toBeCloseTo(61212000, 1);
    expect(habits.size).toBe(0);
    expect(N(state.upgrades[1]!.bought).toNumber()).toBe(0);
  });

  it("finds and executes saving for an unaffordable upgrade, beating repeated affordable purchases", () => {
    const planned = game();
    const greedy = game();
    const planner = createPlannerPolicy({
      makeEngine: engine,
      moves: [],
      options: {
        producerCurrency: "primary",
        movePriority: [],
        minHorizonMs: 10 * MINUTE,
        maxHorizonMs: 10 * MINUTE,
        rolloutTickMs: 1000,
        closedTickMs: 1000,
        significance: { raceMs: 0, primaryDecades: 0 },
      },
    });
    const routine = createRunPolicy(
      { visitMs: MINUTE, prestigeCode: "convert", prestigeRule: { kind: "target", minGain: 1 }, movePriority: [], producerCurrency: "primary", shopFallback: "cheapest" },
      [],
      [],
    );
    const params = { durationMs: 10 * MINUTE, tickLengthMs: 1000, decisionIntervalMs: MINUTE, sampleIntervalMs: MINUTE };
    const report = runBalanceSim({ state: planned, engine: engine(), bot: planner, params });
    runBalanceSim({ state: greedy, engine: engine(), bot: routine, params });
    expect(planner.ledger[0]!.chosen).toEqual({ kind: "save-upgrade", code: "large" });
    expect(report.actions.find((a) => a.kind === "buyUpgrade")?.code).toBe("large");
    expect(N(planned.upgrades.find((u) => u.code === "large")!.bought).toNumber()).toBe(1);
    expect(N(greedy.upgrades.find((u) => u.code === "large")!.bought).toNumber()).toBe(0);
    expect(N(planned.currencies[0]!.amount).gt(N(greedy.currencies[0]!.amount).mul(20))).toBe(true);
    expect(planner.reservation).toBeUndefined();
  });

  it("reserves every purchase cost pool and releases a completed or newly locked target", () => {
    const state = game();
    const e = engine();
    state.upgrades[1]!.extraCosts = [{ currencyCode: "extra", scaling: linear(10) }];
    state.upgrades.push({ code: "other", name: "Other", currencyCode: "extra", amount: NR(0), bought: NR(0), scaling: linear(1), effects: [] });
    const target = { code: "large", level: 1 };
    const purchases = [
      { kind: "buyUpgrade" as const, code: "small" },
      { kind: "buyUpgrade" as const, code: "other" },
    ];
    expect(reservePurchases(state, e, purchases, target)).toEqual([]);
    state.upgrades[1]!.unlock = { kind: "currency", code: "primary", field: "amount", gt: NR(100) };
    expect(activeReservation(state, e, target)).toBeUndefined();
    expect(reservePurchases(state, e, purchases, target)).toEqual(purchases);
    delete state.upgrades[1]!.unlock;
    state.upgrades[1]!.bought = NR(1);
    state.upgrades[1]!.amount = NR(1);
    expect(activeReservation(state, e, target)).toBeUndefined();
  });

  it("does not silently turn automatic purchases off between player visits", () => {
    const state = game();
    const intent = { kind: "buyUpgrade" as const, code: "small" };
    const wrapped = withUpgradeReservation({ id: "automatic", decide: () => [intent] }, { code: "large", level: 1 }, [], {
      periodMs: 10 * MINUTE,
      sessions: [{ startMs: 0, durationMs: 10 * MINUTE, visits: [{ forMs: 10 * MINUTE, everyMs: 5 * MINUTE }] }],
    });
    expect(wrapped.decide({ state, engine: engine(), tSimMs: MINUTE })).toEqual([intent]);
    expect(wrapped.decide({ state, engine: engine(), tSimMs: 5 * MINUTE })).toEqual([]);
  });

  it("does not resurrect an accomplished commitment after an unrelated later reset", () => {
    const state = game();
    const e = engine();
    state.currencies[1]!.amount = NR(120);
    const small = { kind: "buyUpgrade" as const, code: "small" };
    const wrapped = withUpgradeReservation({ id: "routine", decide: () => [small] }, { code: "large", level: 1 }, []);
    expect(wrapped.decide({ state, engine: e, tSimMs: MINUTE })[0]).toEqual({ kind: "buyUpgrade", code: "large" });
    expect(e.buyUpgrade(state, "large")).toBe(true);
    // A later prestige removes the bought level; the completed plan stays completed.
    state.upgrades[1]!.bought = NR(0);
    state.upgrades[1]!.amount = NR(0);
    state.currencies[1]!.amount = NR(50);
    expect(wrapped.decide({ state, engine: e, tSimMs: 2 * MINUTE })).toEqual([small]);
  });

  it("can wait for the highest unlocked producer without spending on a cheaper lower tier", () => {
    const state = game();
    state.producers[0]!.max = undefined;
    state.producers.push({ code: "top", name: "Top", currencyCode: "primary", amount: NR(0), bought: NR(0), scaling: linear(100), produces: [{ code: "p", persec: NR(1) }] });
    state.currencies[0]!.amount = NR(50);
    expect(producerIntents(state, engine(), "primary", "top").map((i) => ("code" in i ? i.code : ""))).toEqual(["p"]);
    expect(producerIntents(state, engine(), "primary", "top-unlocked")).toEqual([]);
    state.currencies[0]!.amount = NR(100);
    expect(producerIntents(state, engine(), "primary", "top-unlocked")).toEqual([{ kind: "buyProducer", code: "top", amount: 1 }]);
  });
});
