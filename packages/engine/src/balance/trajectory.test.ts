import { describe, expect, it } from "vitest";

import { silentLogger } from "../core/di/defaults";
import { Engine } from "../core/engine";
import { ScaleOn, ScalingMethod } from "../models/base";
import { N, NR } from "../nums";
import { createInitialState } from "../state";
import { MockTimeProvider } from "../testing/MockTimeProvider";
import { type TrajectoryCheckpoint, type TrajectoryInput, runTrajectory } from "./trajectory";

function input(tickMs = 1000): TrajectoryInput {
  const state = createInitialState();
  state.currencies = [{ code: "money", name: "Money", primary: true, amount: NR(0) }];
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
  return {
    state,
    engine: new Engine(tickMs, { time: new MockTimeProvider(tickMs), logger: silentLogger }),
    policy: { id: "wait", decide: () => [] },
    decisionMs: 1000,
    durationMs: 5000,
    goals: [{ id: "money", target: NR(10), value: (s) => s.currencies[0]!.amount }],
  };
}

describe("fixed-step trajectories", () => {
  it("pays for a t=0 action, preserves the input and reports the unplayed terminal fraction", () => {
    const spec = input();
    spec.state.currencies[0]!.amount = NR(100);
    spec.durationMs = 2500;
    spec.decisionMs = 10_000;
    spec.policy = { id: "buy", decide: () => [{ kind: "buyProducer", code: "p", amount: 1 }] };
    const before = structuredClone(spec.state);
    const result = runTrajectory(spec);
    expect(spec.state).toEqual(before);
    expect(result).toMatchObject({ termination: "horizon", valid: true, ticks: 2, endedAtMs: 2000, simulatedMs: 2000, unprocessedMs: 500, actions: 1, dropped: 0 });
    expect(N(result.state.currencies[0]!.amount).toNumber()).toBe(4);
    expect(result.decisionLog[0]?.actions[0]).toMatchObject({ tSimMs: 0, kind: "buyProducer", code: "p" });
    expect(N(result.decisionLog[0]!.actions[0]!.kind === "buyProducer" ? result.decisionLog[0]!.actions[0]!.cost : 0).toNumber()).toBe(100);
    expect(spec.engine.getTickLength()).toBe(1000);
  });

  it("keeps decision deadlines independent of economic ticks and never grants a terminal gesture", () => {
    const spec = input(200);
    spec.durationMs = 1200;
    spec.decisionMs = 300;
    const result = runTrajectory(spec);
    expect(result.decisionLog.map((r) => [r.scheduledAtMs, r.tSimMs])).toEqual([
      [0, 0],
      [300, 400],
      [600, 600],
      [900, 1000],
    ]);
    expect(result.maxDecisionLatenessMs).toBe(100);
    expect(result.simulatedMs).toBe(1200);
  });

  it("supports absolute calendar callbacks and explicit end of a decision schedule", () => {
    const spec = input(200);
    spec.initialTimeMs = 10_000;
    spec.durationMs = 2000;
    spec.nextDecisionAt = (t) => (t === 10_000 ? 10_450 : null);
    const result = runTrajectory(spec);
    expect(result.decisionLog.map((r) => r.tSimMs)).toEqual([10_000, 10_600]);
    expect(result).toMatchObject({ endedAtMs: 12_000, simulatedMs: 2000, maxDecisionLatenessMs: 150 });
  });

  it("schedules host automation separately from human decisions and gates individual due calls", () => {
    const spec = input(200);
    const calls: number[] = [];
    spec.durationMs = 2000;
    spec.decisionMs = 10_000;
    spec.automateEveryMs = 500;
    spec.canAutomate = (t) => t >= 1000;
    spec.automate = (_state, _engine, t) => calls.push(t);
    const result = runTrajectory(spec);
    expect(calls).toEqual([1000, 1600, 2000]);
    expect(result).toMatchObject({ decisions: 1, automateEveryMs: 500, maxAutomationLatenessMs: 100 });
  });

  it("stops on a tick crossing before automation can reset it", () => {
    const spec = input(250);
    const calls: number[] = [];
    const checkpoints: TrajectoryCheckpoint[] = [];
    spec.goals = [{ id: "money", target: NR(1), value: (s) => s.currencies[0]!.amount, stop: true }];
    spec.automate = (state, _engine, t) => {
      calls.push(t);
      if (N(state.currencies[0]!.amount).gte(1)) state.currencies[0]!.amount = NR(0);
    };
    spec.onCheckpoint = (c) => checkpoints.push(c);
    const result = runTrajectory(spec);
    expect(result).toMatchObject({ termination: "goal", reason: "money", endedAtMs: 1000, unprocessedMs: 4000 });
    expect(result.goals.money).toEqual({ reachedMs: 1000, final: "1", peak: "1" });
    expect(calls).toEqual([250, 500, 750]);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ tSimMs: 1000, phase: "advance", goalIds: ["money"] });
  });

  it("records short-lived pre-automation milestones once, using owned checkpoint copies", () => {
    const spec = input();
    spec.goals![0]!.target = NR(1);
    const checkpoints: TrajectoryCheckpoint[] = [];
    spec.onCheckpoint = (checkpoint) => {
      checkpoints.push(checkpoint);
      checkpoint.state.currencies[0]!.amount = NR(999);
    };
    spec.automate = (state) => {
      state.currencies[0]!.amount = NR(0);
    };
    const result = runTrajectory(spec);
    expect(result.goals.money).toEqual({ reachedMs: 1000, final: "0", peak: "1" });
    expect(checkpoints).toHaveLength(1);
    expect(N(result.state.currencies[0]!.amount).toNumber()).toBe(0);
  });

  it("stops between individual actions and exposes the actual post-decision state to the log callback", () => {
    const spec = input();
    spec.state.currencies[0]!.amount = NR(1000);
    spec.goals = [{ id: "bought", value: (s) => s.producers[0]!.bought, target: NR(1), stop: true }];
    spec.policy = {
      id: "two",
      decide: () => [
        { kind: "buyProducer", code: "p", amount: 1 },
        { kind: "buyProducer", code: "p", amount: 1 },
      ],
    };
    const observed: number[] = [];
    spec.onDecision = (decision, context) => {
      observed.push(decision.actions.length, N(context.state.producers[0]!.bought).toNumber(), context.tSimMs);
    };
    const result = runTrajectory(spec);
    expect(result).toMatchObject({ termination: "goal", endedAtMs: 0, ticks: 0, actions: 1, dropped: 0 });
    expect(result.decisionLog[0]?.unapplied).toBe(1);
    expect(observed).toEqual([1, 1, 0]);
    expect(result.milestones[0]?.phase).toBe("action");
  });

  it("fails closed on an illegal requested action rather than ranking a dropped-action trajectory", () => {
    const spec = input();
    spec.policy = { id: "illegal", decide: () => [{ kind: "buyProducer", code: "p", amount: 1 }] };
    const result = runTrajectory(spec);
    expect(result).toMatchObject({ termination: "invalid", valid: false, dropped: 1, simulatedMs: 0, actions: 0 });
    expect(result.decisionLog[0]?.dropped).toHaveLength(1);
  });

  it("rejects invalid engine content before the first decision", () => {
    const spec = input();
    spec.state.currencies.push(structuredClone(spec.state.currencies[0]!));
    const result = runTrajectory(spec);
    expect(result).toMatchObject({ termination: "invalid", valid: false, decisions: 0, ticks: 0 });
    expect(result.validationErrors.length).toBeGreaterThan(0);
  });

  it("declares deterministic tick and decision budget exhaustion with actual elapsed time", () => {
    const tickLimited = runTrajectory({ ...input(), maxTicks: 2 });
    expect(tickLimited).toMatchObject({ termination: "budget", reason: "maxTicks", valid: true, simulatedMs: 2000, unprocessedMs: 3000, ticks: 2 });
    const decisionLimited = runTrajectory({ ...input(), maxDecisions: 1 });
    expect(decisionLimited).toMatchObject({ termination: "budget", reason: "maxDecisions", simulatedMs: 1000, decisions: 1 });
  });

  it("does not credit game time or apply a planned action after a long policy exhausts the wall budget", () => {
    const spec = input();
    let wall = 0;
    spec.now = () => wall;
    spec.maxWallMs = 50;
    spec.state.currencies[0]!.amount = NR(100);
    spec.policy = {
      id: "expensive",
      decide: () => {
        wall += 100;
        return [{ kind: "buyProducer", code: "p", amount: 1 }];
      },
    };
    const result = runTrajectory(spec);
    expect(result).toMatchObject({ termination: "budget", reason: "maxWallMs", simulatedMs: 0, ticks: 0, actions: 0, dropped: 0 });
    expect(result.timing).toMatchObject({ policyMs: 100, wallMs: 100 });
    expect(result.decisionLog[0]?.unapplied).toBe(1);
  });

  it("streams samples through actual cancellation, never the requested horizon", () => {
    const spec = input(500);
    const samples: number[] = [];
    spec.sampleEveryMs = 1000;
    spec.onSample = ({ tSimMs }) => samples.push(tSimMs);
    spec.shouldCancel = ({ tSimMs }) => (tSimMs >= 1500 ? "external budget" : false);
    const result = runTrajectory(spec);
    expect(result).toMatchObject({ termination: "cancelled", reason: "external budget", endedAtMs: 1500, unprocessedMs: 3500 });
    expect(samples).toEqual([0, 1000, 1500]);
  });

  it("bounds stored decision logs while streaming every decision and initial/terminal samples", () => {
    const spec = input();
    const decisions: number[] = [];
    const samples: [number, number][] = [];
    spec.durationMs = 4000;
    spec.maxDecisionRecords = 2;
    spec.sampleEveryMs = 2000;
    spec.onDecision = (decision) => decisions.push(decision.tSimMs);
    spec.onSample = ({ state, tSimMs }) => samples.push([tSimMs, N(state.currencies[0]!.amount).toNumber()]);
    const result = runTrajectory(spec);
    expect(decisions).toEqual([0, 1000, 2000, 3000]);
    expect(result.decisionLog).toHaveLength(2);
    expect(result.decisionLogOmitted).toBe(2);
    expect(samples).toEqual([
      [0, 0],
      [2000, 2],
      [4000, 4],
    ]);
  });

  it("does not mistake floating point alignment for an unplayed whole frame", () => {
    const result = runTrajectory({ ...input(1000 / 30), durationMs: 1000 });
    expect(result).toMatchObject({ ticks: 30, simulatedMs: 1000, unprocessedMs: 0, valid: true });
    expect(N(result.state.currencies[0]!.amount).toNumber()).toBeCloseTo(1, 10);
  });

  it("rejects a backward schedule and invalid configuration explicitly", () => {
    const result = runTrajectory({ ...input(), nextDecisionAt: (t) => t });
    expect(result).toMatchObject({ termination: "invalid", simulatedMs: 0, decisions: 1 });
    expect(result.reason).toContain("future finite time");
    expect(() => runTrajectory({ ...input(), decisionMs: 0 })).toThrow("decisionMs");
    expect(() => runTrajectory({ ...input(), maxTicks: -1 })).toThrow("maxTicks");
  });
});
