import { describe, expect, it } from "vitest";

import { silentLogger } from "../core/di/defaults";
import { Engine } from "../core/engine";
import { ScaleOn, ScalingMethod } from "../models/base";
import { N, NR } from "../nums";
import { createInitialState } from "../state";
import { MockTimeProvider } from "../testing/MockTimeProvider";
import { type ExperimentInput, runExperiment } from "./experiment";

function input(): ExperimentInput {
  const state = createInitialState();
  state.currencies = [{ code: "money", name: "Money", primary: true, amount: NR(100) }];
  state.producers = [
    {
      code: "p",
      name: "P",
      currencyCode: "money",
      amount: NR(1),
      bought: NR(0),
      produces: [{ code: "money", persec: NR(1) }],
      scaling: { base: NR(100), coeff: NR(2), func: ScalingMethod.Geometric, scaleOn: ScaleOn.self },
    },
  ];
  state.upgrades = [
    {
      code: "decorative",
      name: "Decorative",
      currencyCode: "money",
      amount: NR(0),
      bought: NR(0),
      max: NR(1),
      scaling: { base: NR(100), coeff: NR(0), func: ScalingMethod.Linear, scaleOn: ScaleOn.self },
      effects: [],
    },
  ];
  return {
    state,
    makeEngine: (tick) => new Engine(tick, { time: new MockTimeProvider(tick), logger: silentLogger }),
    branches: [{ id: "wait" }, { id: "buy", start: (s, e) => e.buyUpgrade(s, "decorative") }],
    policies: [{ id: "idle", make: () => ({ id: "idle", decide: () => [] }) }],
    goals: [{ id: "money", target: NR(150), value: (s) => s.currencies[0]!.amount }],
    durationMs: 100_000,
    decisionMs: 1000,
    sampleMs: 1000,
    ticks: [250, 125],
  };
}

describe("paired experiments", () => {
  it("charges an upgrade and finds that buying a useless one delays the frontier", () => {
    const spec = input();
    const before = structuredClone(spec.state);
    const result = runExperiment(spec);
    expect(spec.state).toEqual(before);
    expect(result.rankings.money).toEqual({ status: "stable", bestFound: { branch: "wait", kind: "action", policy: "idle" } });
    expect(result.runs.find((r) => r.branch === "wait")!.goals.money!.reachedMs).toBe(50_000);
    expect(result.runs.find((r) => r.branch === "buy")!.goals.money).toEqual({ reachedMs: null, final: "100" });
  });

  it("does not turn an unaffordable intervention into a free upgrade", () => {
    const spec = input();
    spec.state.currencies[0]!.amount = NR(0);
    const result = runExperiment(spec);
    expect(result.runs.filter((r) => r.branch === "buy").every((r) => !r.available)).toBe(true);
    expect(result.rankings.money!.bestFound?.branch).toBe("wait");
  });

  it("refuses a confident ranking when a deep chain depends on the integration step", () => {
    const spec = input();
    spec.state.currencies[0]!.amount = NR(0);
    const proto = spec.state.producers[0]!;
    spec.state.producers = Array.from({ length: 8 }, (_, i) => ({
      ...structuredClone(proto),
      code: `p${i}`,
      amount: NR(i === 7 ? 1 : 0),
      produces: [{ code: i === 0 ? "money" : `p${i - 1}`, persec: NR(1) }],
    }));
    spec.branches = [{ id: "wait" }];
    spec.ticks = [60_000, 30_000];
    spec.durationMs = 600_000;
    spec.sampleMs = spec.decisionMs = 60_000;
    const result = runExperiment(spec);
    expect(result.convergence[0]!.stable).toBe(false);
    expect(result.rankings.money).toEqual({ status: "unstable", bestFound: null });
  });

  it("uses fresh policies per branch and resolution and samples passive progress without actions", () => {
    const spec = input();
    let factories = 0;
    spec.policies = [
      {
        id: "single",
        make: () => {
          factories++;
          let used = false;
          return {
            id: "single",
            decide: () => {
              if (used) return [];
              used = true;
              return [{ kind: "buyProducer", code: "p", amount: 1 }];
            },
          };
        },
      },
    ];
    const result = runExperiment(spec);
    expect(factories).toBe(4);
    expect(result.runs.filter((r) => r.branch === "wait").map((r) => r.actions)).toEqual([1, 1]);
    expect(result.runs[0]!.firstActions).toEqual([{ tMs: 0, kind: "buyProducer", code: "p" }]);
    expect(N(result.runs[0]!.goals.money!.final).gt(0)).toBe(true);
  });

  it("preserves a diagnostic ablation label even when that intervention wins", () => {
    const spec = input();
    spec.branches.push({
      id: "free-stock",
      kind: "ablation",
      start: (state) => {
        state.currencies[0]!.amount = NR(1000);
        return true;
      },
    });
    const result = runExperiment(spec);
    expect(result.rankings.money).toEqual({ status: "stable", bestFound: { branch: "free-stock", kind: "ablation", policy: "idle" } });
    expect(result.runs.filter((run) => run.branch === "free-stock").every((run) => run.kind === "ablation")).toBe(true);
    expect(result.convergence.find((entry) => entry.branch === "free-stock")?.kind).toBe("ablation");
  });

  it("refuses a confident ranking for policies that request invalid actions at either resolution", () => {
    const spec = input();
    spec.branches = [{ id: "wait" }];
    spec.policies = [{ id: "invalid", make: () => ({ id: "invalid", decide: () => [{ kind: "buyUpgrade", code: "missing" }] }) }];
    const result = runExperiment(spec);
    expect(result.runs.every((run) => run.dropped > 0)).toBe(true);
    expect(result.convergence[0]?.reasons).toContain("policy requested unavailable actions");
    expect(result.rankings.money).toEqual({ status: "unstable", bestFound: null });
  });

  it("records an initial legal decision before any production and never acts beyond the horizon", () => {
    const spec = input();
    spec.branches = [{ id: "wait" }];
    spec.durationMs = 1000;
    spec.policies = [
      {
        id: "buy-now",
        make: () => ({
          id: "buy-now",
          decide: ({ state, engine }) => (engine.producerPurchaseBlock(state, state.producers[0]!, 1) ? [] : [{ kind: "buyProducer", code: "p", amount: 1 }]),
        }),
      },
    ];
    const result = runExperiment(spec);
    for (const run of result.runs) {
      expect(run.actions).toBe(1);
      expect(run.dropped).toBe(0);
      expect(run.firstActions).toEqual([{ tMs: 0, kind: "buyProducer", code: "p" }]);
      expect(N(run.goals.money!.final).toNumber()).toBeCloseTo(2, 8);
    }
  });

  it("rejects an engine factory that silently ignores the requested resolution", () => {
    const spec = input();
    spec.makeEngine = () => new Engine(1000, { time: new MockTimeProvider(1000), logger: silentLogger });
    expect(() => runExperiment(spec)).toThrow("requested tick");
  });

  it("checks the ranked frontier time independently of an unstable later terminal value", () => {
    const spec = input();
    spec.state.currencies[0]!.amount = NR(0);
    const proto = spec.state.producers[0]!;
    spec.state.producers = Array.from({ length: 8 }, (_, i) => ({
      ...structuredClone(proto),
      code: `p${i}`,
      amount: NR(i === 0 || i === 7 ? 1 : 0),
      produces: [{ code: i === 0 ? "money" : `p${i - 1}`, persec: NR(1) }],
    }));
    spec.branches = [{ id: "wait" }];
    spec.ticks = [60_000, 30_000];
    spec.durationMs = 600_000;
    spec.sampleMs = spec.decisionMs = 60_000;
    spec.goals = [
      { id: "early", target: NR(1), value: (state) => state.currencies[0]!.amount },
      { id: "future", target: NR("1e100"), value: (state) => state.currencies[0]!.amount },
    ];
    const result = runExperiment(spec);
    expect(result.convergence[0]!.stable).toBe(false);
    expect(result.convergence[0]!.goals.early!.stable).toBe(true);
    expect(result.convergence[0]!.goals.future!.stable).toBe(false);
    expect(result.rankings.early).toEqual({ status: "stable", bestFound: { branch: "wait", kind: "action", policy: "idle" } });
    expect(result.rankings.future).toEqual({ status: "unstable", bestFound: null });
  });

  it("observes a frontier before host automation immediately resets its currency", () => {
    const spec = input();
    spec.state.currencies[0]!.amount = NR(0);
    spec.branches = [{ id: "wait" }];
    spec.durationMs = 20_000;
    spec.goals = [{ id: "money", target: NR(10), value: (state) => state.currencies[0]!.amount }];
    spec.automate = (state) => {
      if (N(state.currencies[0]!.amount).gte(10)) state.currencies[0]!.amount = NR(0);
    };
    const result = runExperiment(spec);
    for (const run of result.runs) {
      expect(run.goals.money).toEqual({ reachedMs: 10_000, final: "0" });
      expect(run.goalObservationMs).toBe(run.tickMs);
    }
    expect(result.rankings.money!.status).toBe("stable");
  });

  it("rejects clocks which would silently discard time in Engine.advance", () => {
    const spec = input();
    spec.ticks = [333, 125];
    expect(() => runExperiment(spec)).toThrow("align");
  });

  it("reports equally stalled strategies as a tie instead of selecting an expert", () => {
    const spec = input();
    spec.state.producers = [];
    spec.branches = [{ id: "wait" }];
    spec.policies.push({ id: "another", make: () => ({ id: "another", decide: () => [] }) });
    const result = runExperiment(spec);
    expect(result.rankings.money!.status).toBe("tied");
    expect(result.rankings.money!.bestFound).toBeNull();
    expect(result.rankings.money!.tiedBest).toHaveLength(2);
  });
});
