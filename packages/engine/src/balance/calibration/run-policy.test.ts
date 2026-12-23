import { describe, expect, it } from "vitest";

import { silentLogger } from "../../core/di/defaults";
import { Engine } from "../../core/engine";
import type { Currency, Prestige, Producer, Upgrade } from "../../models/base";
import { ScaleOn, ScalingMethod } from "../../models/base";
import { N, NR } from "../../nums";
import { createInitialState } from "../../state";
import type { GameState } from "../../state";
import { MockTimeProvider } from "../../testing/MockTimeProvider";
import { applyBotIntent, runBalanceSim } from "../harness";
import type { GameMove } from "../types";
import { nextOpenAt } from "./presence";
import { type RunPolicyOptions, automationIntents, cheapestShopIntents, createRunPolicy, producerIntents, readyMoveIntents, shopOrderIntents } from "./run-policy";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const linear = (base: number, coeff: number) => ({ base: NR(base), coeff: NR(coeff), func: ScalingMethod.Linear, scaleOn: ScaleOn.self });

/** Two chained producers paid in the primary, two prestiges (the second resets the first's currency), three shop upgrades. */
function game(): GameState {
  const primary: Currency = { code: "primary", name: "Primary", primary: true, amount: NR(0), persecDelta: NR(0), resetsOn: ["convert"] };
  const prestige: Currency = { code: "prestige", name: "Prestige", amount: NR(0), earned: NR(0), gainMult: NR(1), resetsOn: ["ascend"], resetsEarnedOn: ["ascend"] };
  const ascension: Currency = { code: "ascension", name: "Ascension", amount: NR(0), earned: NR(0) };
  const p1: Producer = {
    code: "p1",
    name: "P1",
    currencyCode: "primary",
    amount: NR(0),
    bought: NR(0),
    resetsOn: ["convert"],
    produces: [{ code: "primary", persec: NR(1) }],
    scaling: linear(5, 1),
  };
  const p2: Producer = {
    code: "p2",
    name: "P2",
    currencyCode: "primary",
    amount: NR(0),
    bought: NR(0),
    resetsOn: ["convert"],
    produces: [{ code: "p1", persec: NR(0.1) }],
    scaling: linear(100, 20),
  };
  const upgrade = (code: string, cost: number, max?: number): Upgrade => ({
    code,
    name: code,
    currencyCode: "prestige",
    amount: NR(0),
    bought: NR(0),
    scaling: linear(cost, 0),
    effects: [],
    ...(max !== undefined && { max: NR(max) }),
  });
  const convert: Prestige = {
    code: "convert",
    currencyCode: "prestige",
    source: { kind: "currency", code: "primary", path: "amount" },
    target: { kind: "currency", code: "prestige", path: "amount" },
    func: linear(0, 1 / 1e6),
    effects: [],
  };
  const ascend: Prestige = {
    code: "ascend",
    currencyCode: "ascension",
    source: { kind: "currency", code: "prestige", path: "earned" },
    target: { kind: "currency", code: "ascension", path: "amount" },
    func: linear(0, 0.25),
    effects: [],
  };
  return {
    ...createInitialState(),
    producers: [p1, p2],
    currencies: [primary, prestige, ascension],
    upgrades: [upgrade("u-a", 3, 1), upgrade("u-b", 2), upgrade("u-c", 5)],
    prestiges: [convert, ascend],
  };
}

const engine = () => new Engine(MINUTE, { time: new MockTimeProvider(MINUTE), logger: silentLogger });
const setAmount = (state: GameState, code: string, value: number): void => {
  const entity = state.currencies.find((c) => c.code === code) ?? state.producers.find((p) => p.code === code);
  if (!entity) throw new Error(code);
  entity.amount = NR(value);
};

const OPTIONS: RunPolicyOptions = { visitMs: MINUTE, prestigeCode: "convert", prestigeRule: { kind: "target", minGain: 1 }, movePriority: [], producerCurrency: "primary" };

describe("run policy helpers", () => {
  it("shopOrderIntents buys the order up to the first item it cannot pay and shares the budget", () => {
    const state = game();
    const e = engine();
    setAmount(state, "prestige", 5);
    const budget = new Map();
    expect(
      shopOrderIntents(
        state,
        e,
        [
          { code: "u-b", level: 1 },
          { code: "u-a", level: 1 },
          { code: "u-c", level: 1 },
        ],
        budget,
      ),
    ).toEqual([
      { kind: "buyUpgrade", code: "u-b" },
      { kind: "buyUpgrade", code: "u-a" },
    ]);
    expect(N(budget.get("prestige")!).toNumber()).toBe(0);
    expect(() => shopOrderIntents(state, e, [{ code: "nope", level: 1 }])).toThrow(/nope/);
  });

  it("producerIntents buys from the highest unlocked producer down, or only that one", () => {
    const state = game();
    const e = engine();
    setAmount(state, "primary", 200);
    expect(producerIntents(state, e, "primary")).toEqual([
      { kind: "buyProducer", code: "p2", amount: 1 },
      { kind: "buyProducer", code: "p1", amount: 10 },
    ]);
    expect(producerIntents(state, e, "primary", "top")).toEqual([{ kind: "buyProducer", code: "p2", amount: 1 }]);
    expect(producerIntents(state, e, "primary", "all", new Set(["p1"]))).toEqual([{ kind: "buyProducer", code: "p1", amount: 16 }]);
    setAmount(state, "primary", 50);
    // The top producer is too dear: `top` buys the highest one it can pay, like `all` here.
    expect(producerIntents(state, e, "primary", "top")).toEqual([{ kind: "buyProducer", code: "p1", amount: 6 }]);
    expect(producerIntents(state, e, "primary", "all")).toEqual([{ kind: "buyProducer", code: "p1", amount: 6 }]);
  });

  it("cheapestShopIntents buys the cheapest affordable prestige upgrade again and again, excluded codes left alone", () => {
    const state = game();
    const e = engine();
    setAmount(state, "prestige", 9);
    // u-b costs 2 and has no cap: four of them (8) before u-a (3) is out of reach; u-c (5) never.
    expect(cheapestShopIntents(state, e, new Set())).toEqual([
      { kind: "buyUpgrade", code: "u-b" },
      { kind: "buyUpgrade", code: "u-b" },
      { kind: "buyUpgrade", code: "u-b" },
      { kind: "buyUpgrade", code: "u-b" },
    ]);
    expect(cheapestShopIntents(state, e, new Set(["u-b"]))).toEqual([
      { kind: "buyUpgrade", code: "u-a" },
      { kind: "buyUpgrade", code: "u-c" },
    ]);
    expect(cheapestShopIntents(state, e, new Set(), new Map(), new Set(["u-c"]))).toEqual([{ kind: "buyUpgrade", code: "u-c" }]);
    setAmount(state, "prestige", 1);
    expect(cheapestShopIntents(state, e, new Set())).toEqual([]);
  });

  it("readyMoveIntents and automationIntents follow the priority and the automation sets", () => {
    const state = game();
    const e = engine();
    setAmount(state, "primary", 200);
    const moves: GameMove[] = [
      { code: "a", ready: () => true, apply: () => true },
      { code: "b", ready: () => false, apply: () => true },
      { code: "c", ready: () => true, apply: () => true },
    ];
    expect(readyMoveIntents(state, e, ["c", "b", "a"], moves)).toEqual([
      { kind: "move", code: "c" },
      { kind: "move", code: "a" },
    ]);
    expect(readyMoveIntents(state, e, ["c", "a"], moves, new Set(["a"]))).toEqual([{ kind: "move", code: "a" }]);
    expect(readyMoveIntents(state, e, ["c", "a"], moves, undefined, (code) => code === "c")).toEqual([{ kind: "move", code: "a" }]);
    expect(automationIntents(state, e, { moves: () => new Set(["a"]), producers: () => new Set(["p1"]) }, ["a"], moves, "primary")).toEqual([{ kind: "move", code: "a" }]);
    expect(automationIntents(state, e, { moves: () => new Set(["b"]), producers: () => new Set(["p1"]) }, ["b"], moves, "primary")).toEqual([
      { kind: "buyProducer", code: "p1", amount: 16 },
    ]);
    expect(automationIntents(state, e, undefined, ["a"], moves, "primary")).toEqual([]);
  });
});

describe("createRunPolicy options", () => {
  const decideAt = (state: GameState, opts: Partial<RunPolicyOptions>, moves: GameMove[] = [], tSimMs = MINUTE) =>
    createRunPolicy({ ...OPTIONS, ...opts }, [], moves).decide({ state, engine: engine(), tSimMs });

  it("producerMode top buys only the highest unlocked producer it can pay, all keeps today's behaviour", () => {
    const state = game();
    setAmount(state, "primary", 200);
    expect(decideAt(state, {})).toEqual([
      { kind: "buyProducer", code: "p2", amount: 1 },
      { kind: "buyProducer", code: "p1", amount: 10 },
    ]);
    expect(decideAt(state, { producerMode: "top" })).toEqual([{ kind: "buyProducer", code: "p2", amount: 1 }]);
  });

  it("producerMode save buys nothing until a move or a prestige of the policy fires, then buys the top", () => {
    const state = game();
    setAmount(state, "primary", 200);
    const move: GameMove = { code: "m", ready: (s) => N(s.currencies[0]!.amount).gte(500), apply: () => true };
    const bot = createRunPolicy({ ...OPTIONS, producerMode: "save", movePriority: ["m"] }, [], [move]);
    const e = engine();
    expect(bot.decide({ state, engine: e, tSimMs: MINUTE })).toEqual([]);
    setAmount(state, "primary", 500);
    expect(bot.decide({ state, engine: e, tSimMs: 2 * MINUTE })).toEqual([{ kind: "move", code: "m" }]);
    // Released: the highest producer it can pay, p1 with 20, p2 with 200.
    setAmount(state, "primary", 20);
    expect(bot.decide({ state, engine: e, tSimMs: 3 * MINUTE })).toEqual([{ kind: "buyProducer", code: "p1", amount: 3 }]);
    setAmount(state, "primary", 200);
    expect(bot.decide({ state, engine: e, tSimMs: 4 * MINUTE })).toEqual([{ kind: "buyProducer", code: "p2", amount: 1 }]);
  });

  it("otherPrestiges are taken by their rule after the main one; stateful rules are refused", () => {
    const state = game();
    setAmount(state, "prestige", 8);
    state.currencies.find((c) => c.code === "prestige")!.earned = NR(8);
    // The main prestige pays nothing (primary 0); ascend pays 2 of 8 earned.
    expect(decideAt(state, {})).toEqual([]);
    expect(decideAt(state, { otherPrestiges: { ascend: { kind: "target", minGain: 2 } } })).toEqual([{ kind: "prestige", code: "ascend" }]);
    expect(decideAt(state, { otherPrestiges: { ascend: { kind: "target", minGain: 3 } } })).toEqual([]);
    setAmount(state, "primary", 1e6);
    expect(decideAt(state, { otherPrestiges: { ascend: { kind: "target", minGain: 2 } } })).toEqual([{ kind: "prestige", code: "convert" }]);
    expect(() => createRunPolicy({ ...OPTIONS, otherPrestiges: { ascend: { kind: "estimateRate" } } }, [], [])).toThrow(/estimateRate/);
    expect(() => createRunPolicy({ ...OPTIONS, otherPrestiges: { ascend: { kind: "bestRate" } } }, [], [])).toThrow(/bestRate/);
    expect(() => createRunPolicy({ ...OPTIONS, producerMode: "some" as "all" }, [], [])).toThrow(/some/);
  });

  it("shopFallback cheapest spends the prestige currency left by the order", () => {
    const state = game();
    setAmount(state, "prestige", 7);
    const bot = createRunPolicy({ ...OPTIONS, shopFallback: "cheapest" }, [{ code: "u-c", level: 1 }], []);
    // The order takes u-c (5); of the 2 left the cheapest of the rest (u-b, 2) follows.
    expect(bot.decide({ state, engine: engine(), tSimMs: MINUTE })).toEqual([
      { kind: "buyUpgrade", code: "u-c" },
      { kind: "buyUpgrade", code: "u-b" },
    ]);
    expect(createRunPolicy({ ...OPTIONS }, [{ code: "u-c", level: 1 }], []).decide({ state, engine: engine(), tSimMs: MINUTE })).toEqual([{ kind: "buyUpgrade", code: "u-c" }]);
  });
});

describe("harness additions", () => {
  it("applyBotIntent applies an intent or returns undefined, like the loop", () => {
    const state = game();
    const e = engine();
    setAmount(state, "primary", 200);
    expect(applyBotIntent(state, e, { kind: "buyProducer", code: "p2", amount: 1 }, 0)?.kind).toBe("buyProducer");
    expect(N(state.producers[1]!.amount).toNumber()).toBe(1);
    expect(applyBotIntent(state, e, { kind: "buyProducer", code: "p2", amount: 100 }, 0)).toBeUndefined();
    expect(applyBotIntent(state, e, { kind: "prestige", code: "convert" }, 0)).toBeUndefined();
    expect(applyBotIntent(state, e, { kind: "move", code: "none" }, 0, [])).toBeUndefined();
  });

  it("jumpTo advances a stretch in one go at the coarse tick and decides on arrival", () => {
    const state = game();
    setAmount(state, "p1", 1);
    const decisions: number[] = [];
    const report = runBalanceSim({
      state,
      engine: engine(),
      bot: {
        id: "spy",
        decide: ({ tSimMs }) => {
          decisions.push(tSimMs);
          return [];
        },
      },
      params: { durationMs: 3 * HOUR, tickLengthMs: MINUTE, decisionIntervalMs: MINUTE, sampleIntervalMs: MINUTE },
      // Minutes 10..130 are "closed": jumped in one go at a one-hour tick.
      jumpTo: (t) => (t === 10 * MINUTE ? 130 * MINUTE : undefined),
      tickLengthAt: (t) => (t === 10 * MINUTE ? HOUR : undefined),
    });
    expect(decisions.slice(0, 11)).toEqual(Array.from({ length: 10 }, (_, i) => (i + 1) * MINUTE).concat([131 * MINUTE]));
    expect(decisions.length).toBe(10 + 50);
    // Production was not lost in the jump: 3 h at 1/s.
    expect(N(state.currencies[0]!.amount).toNumber()).toBe(3 * 3600);
    expect(report.series.length).toBe(60);
  });

  it("nextOpenAt finds the next session start, this period or the next", () => {
    const presence = {
      periodMs: 24 * HOUR,
      sessions: [
        { startMs: 2 * HOUR, durationMs: HOUR, visits: [{ forMs: HOUR, everyMs: MINUTE }] },
        { startMs: 10 * HOUR, durationMs: HOUR, visits: [{ forMs: HOUR, everyMs: MINUTE }] },
      ],
    };
    expect(nextOpenAt(presence, 0)).toBe(2 * HOUR);
    expect(nextOpenAt(presence, 2 * HOUR + 5 * MINUTE)).toBe(2 * HOUR + 5 * MINUTE);
    expect(nextOpenAt(presence, 5 * HOUR)).toBe(10 * HOUR);
    expect(nextOpenAt(presence, 20 * HOUR)).toBe(26 * HOUR);
    expect(nextOpenAt(presence, 24 * HOUR + 11 * HOUR)).toBe(24 * HOUR + 24 * HOUR + 2 * HOUR);
  });
});
