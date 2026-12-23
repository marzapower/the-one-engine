import { describe, expect, it } from "vitest";

import { silentLogger } from "../../core/di/defaults";
import { Engine } from "../../core/engine";
import { ScaleOn, ScalingMethod } from "../../models/base";
import { N, NR } from "../../nums";
import { createInitialState } from "../../state";
import { MockTimeProvider } from "../../testing/MockTimeProvider";
import type { BotIntent } from "../types";
import { currencySampleAt, simulateOrder } from "./simulate";
import type { SimulateOrderInput } from "./simulate";

const MIN = 60_000;
const fixed = (base: number) => ({ base: NR(base), coeff: NR(0), func: ScalingMethod.Linear, scaleOn: ScaleOn.self });

function telemetryInput(overrides: Partial<SimulateOrderInput> = {}): SimulateOrderInput {
  return {
    makeSim: () => {
      const state = createInitialState();
      state.currencies = [
        { code: "primary", name: "Primary", primary: true, amount: NR(0), resetsOn: ["lower", "upper"] },
        { code: "fragments", name: "Fragments", amount: NR(100), earned: NR(100), resetsOn: ["upper"], resetsEarnedOn: ["upper"] },
        { code: "cocoons", name: "Cocoons", amount: NR(0) },
      ];
      state.prestiges = [
        {
          code: "lower",
          currencyCode: "fragments",
          source: { kind: "currency", code: "primary", path: "amount" },
          target: { kind: "currency", code: "fragments", path: "amount" },
          func: fixed(10),
          effects: [],
        },
        {
          code: "upper",
          currencyCode: "cocoons",
          source: { kind: "currency", code: "fragments", path: "earned" },
          target: { kind: "currency", code: "cocoons", path: "amount" },
          func: fixed(1),
          effects: [],
        },
      ];
      state.upgrades = [
        {
          code: "drip",
          name: "Drip",
          currencyCode: "fragments",
          bought: NR(1),
          amount: NR(1),
          scaling: fixed(2),
          effects: [],
          behaviors: [{ kind: "prestigeDrip", prestigeCode: "lower", ratePerSecond: 0.01 }],
        },
      ];
      return { state, engine: new Engine(1000, { time: new MockTimeProvider(1000), logger: silentLogger }) };
    },
    moves: () => [],
    policy: { visitMs: MIN, prestigeCode: "lower", prestigeRule: { kind: "target", minGain: Infinity }, movePriority: [], producerCurrency: "primary" },
    job: { id: "telemetry", origin: "reference", order: [] },
    horizonMs: 2.5 * MIN,
    milestones: [1e100],
    tickLengthMs: 1000,
    makeBot: () => ({ id: "idle", decide: () => [] }),
    ...overrides,
  };
}

const atTimes =
  (actions: Record<number, BotIntent>): NonNullable<SimulateOrderInput["makeBot"]> =>
  () => ({
    id: "script",
    decide: ({ tSimMs }) => (actions[tSimMs] ? [actions[tSimMs]!] : []),
  });

describe("calibration currency observations", () => {
  it("includes passive income from the open run and excludes the initial earned stock from simulation totals", () => {
    const result = simulateOrder(telemetryInput());
    expect(result.runs).toEqual([]);
    expect(result.currencySeriesIssues).toEqual([]);
    expect(result.currencySeries?.map((sample) => sample.tSimMs)).toEqual([0, MIN, 2 * MIN, 2.5 * MIN]);
    const initial = currencySampleAt(result, 0)!;
    expect(initial).toMatchObject({ earned: "100", amount: "100", totalEarned: "0" });
    const final = currencySampleAt(result, result.endedAtMs)!;
    expect(N(final.earned).toNumber()).toBeCloseTo(115, 8);
    expect(N(final.totalEarned).toNumber()).toBeCloseTo(15, 8);
    expect(final.prestigeEarned).toBe("0");
    expect(N(final.otherEarned).toNumber()).toBeCloseTo(15, 8);
  });

  it("separates the reset reward from passive income without dropping the unfinished next run", () => {
    const result = simulateOrder(telemetryInput({ horizonMs: 3 * MIN, makeBot: atTimes({ [2 * MIN]: { kind: "prestige", code: "lower" } }) }));
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]!.gain).toBeCloseTo(22, 8);
    expect(result.runs[0]!.prestigeGain).toBe(10);
    expect(result.runs[0]!.otherGain).toBeCloseTo(12, 8);
    const final = currencySampleAt(result, 3 * MIN)!;
    expect(N(final.totalEarned).toNumber()).toBeCloseTo(28, 8);
    expect(N(final.prestigeEarned).toNumber()).toBe(10);
    expect(N(final.otherEarned).toNumber()).toBeCloseTo(18, 8);
  });

  it("tracks epochs through an upper reset and restarts the lower run baseline", () => {
    const result = simulateOrder(
      telemetryInput({
        horizonMs: 3 * MIN,
        runMarks: () => ["started"],
        makeBot: atTimes({
          [MIN]: { kind: "prestige", code: "lower" },
          [2 * MIN]: { kind: "prestige", code: "upper" },
          [3 * MIN]: { kind: "prestige", code: "lower" },
        }),
      }),
    );
    expect(result.currencySeriesIssues).toEqual([]);
    expect(result.runs).toHaveLength(2);
    expect(result.runs[0]).toMatchObject({ epoch: 0, prestigeGain: 10 });
    expect(result.runs[1]).toMatchObject({ epoch: 1, startMs: 2 * MIN, endMs: 3 * MIN, prestigeGain: 10 });
    expect(result.runs[1]!.gain).toBeCloseTo(16, 8);
    expect(result.runs[1]!.otherGain).toBeCloseTo(6, 8);
    expect(currencySampleAt(result, 2 * MIN)).toMatchObject({ epoch: 1, earned: "0", amount: "0" });
    const final = currencySampleAt(result, 3 * MIN)!;
    expect(N(final.earned).toNumber()).toBeCloseTo(16, 8);
    expect(N(final.totalEarned).toNumber()).toBeCloseTo(38, 8);
    expect(N(final.prestigeEarned).toNumber()).toBe(20);
    expect(N(final.otherEarned).toNumber()).toBeCloseTo(18, 8);
  });

  it("keeps the final post-purchase balance at a shared sample time", () => {
    const result = simulateOrder(telemetryInput({ horizonMs: MIN, makeBot: atTimes({ [MIN]: { kind: "buyUpgrade", code: "drip" } }) }));
    const final = currencySampleAt(result, MIN)!;
    expect(N(final.earned).toNumber()).toBeCloseTo(106, 8);
    expect(N(final.amount).toNumber()).toBeCloseTo(104, 8);
    expect(result.currencySeries?.map((sample) => sample.tSimMs)).toEqual([0, MIN]);
  });

  it("never fabricates data after an early stop, and reports the actual previous observation between samples", () => {
    const result = simulateOrder(telemetryInput({ milestones: [101], horizonMs: 10 * MIN }));
    expect(result.endedAtMs).toBe(MIN);
    expect(currencySampleAt(result, 30_000)?.tSimMs).toBe(0);
    expect(currencySampleAt(result, MIN + 1)).toBeUndefined();
    expect(currencySampleAt(result, -1)).toBeUndefined();
    expect(currencySampleAt(result, NaN)).toBeUndefined();
    expect(currencySampleAt({ ...result, currencySeries: undefined }, MIN)).toBeUndefined();
  });

  it("refuses cumulative results when an internal automatic prestige could reset earnings between samples", () => {
    const base = telemetryInput();
    const result = simulateOrder({
      ...base,
      makeSim: () => {
        const sim = base.makeSim();
        sim.state.upgrades.push({
          code: "auto",
          name: "Automatic upper reset",
          currencyCode: "fragments",
          amount: NR(0),
          bought: NR(0),
          scaling: fixed(1),
          effects: [],
          behaviors: [{ kind: "autoPrestige", prestigeCode: "upper", ratio: 1 }],
        });
        return sim;
      },
    });
    expect(result.currencySeriesIssues).toEqual(['automatic prestige "upper" can change tracked earnings between observations']);
    expect(currencySampleAt(result, result.endedAtMs)).toBeUndefined();
  });

  it("keeps initial and final observations JSON-safe above the JavaScript number range", () => {
    const base = telemetryInput();
    const result = simulateOrder({
      ...base,
      horizonMs: 0,
      makeSim: () => {
        const sim = base.makeSim();
        sim.state.currencies[1]!.amount = NR("1e400");
        sim.state.currencies[1]!.earned = NR("1e400");
        return sim;
      },
    });
    const initial = currencySampleAt(JSON.parse(JSON.stringify(result)), 0)!;
    expect(N(initial.amount).eq("1e400")).toBe(true);
    expect(N(initial.earned).eq("1e400")).toBe(true);
    expect(initial.totalEarned).toBe("0");
  });
});
