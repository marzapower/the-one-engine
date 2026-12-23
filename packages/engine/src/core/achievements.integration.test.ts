import { describe, expect, it } from "vitest";

import { type GrowthFunction, ScaleOn, ScalingMethod } from "../models/base";
import { N, NR } from "../nums";
import { type GameState, createInitialState } from "../state";
import { MockTimeProvider } from "../testing/MockTimeProvider";
import { silentLogger } from "./di/defaults";
import { Engine } from "./engine";

const linear = (base: number): GrowthFunction => ({ base: NR(base), coeff: NR(1), func: ScalingMethod.Linear, scaleOn: ScaleOn.self });
const tenGold = { kind: "currency", code: "gold", field: "amount", target: 10 } as const;

function setup(achievements: GameState["achievements"]) {
  const calls: string[] = [];
  const engine = new Engine(1000, { time: new MockTimeProvider(1000), logger: silentLogger, onAchievement: (_, achievement) => calls.push(achievement.code) });
  const state = createInitialState();
  state.achievements = achievements;
  state.currencies.push({ code: "gold", name: "Gold", amount: NR(0), resetsOn: ["reset"] }, { code: "stars", name: "Stars", amount: NR(0) });
  const stock = { currencyCode: "gold", bought: NR(0), scaling: linear(10), resetsOn: ["reset"] };
  state.producers.push({ ...stock, code: "mine", name: "Mine", amount: NR(1), resetsTo: NR(1), produces: [{ code: "gold", persec: NR(10) }] });
  state.upgrades.push({ ...stock, code: "drill", name: "Drill", amount: NR(0), effects: [] });
  state.prestiges.push({
    code: "reset",
    currencyCode: "stars",
    source: { kind: "currency", code: "gold", path: "amount" },
    target: { kind: "currency", code: "stars", path: "amount" },
    func: linear(0),
    effects: [],
  });
  return { engine, state, calls, gold: state.currencies[0]!, mine: state.producers[0]!, drill: state.upgrades[0]!, reset: state.prestiges[0]! };
}

describe("achievements in an engine session", () => {
  it.each(["mine", "drill"])("captures the balance before a manual %s purchase spends all of it", (code) => {
    const { state, engine, gold, calls } = setup([{ code: "funded", condition: tenGold }]);
    gold.amount = NR(10);
    expect(code === "mine" ? engine.buyProducer(state, code) : engine.buyUpgrade(state, code)).toBe(true);
    expect(N(gold.amount).toNumber()).toBe(0);
    expect(calls).toEqual(["funded"]);
  });

  it("combines a host-awarded achievement with the existing unlock gate", () => {
    const { state, engine, gold, drill, calls } = setup([{ code: "threshold", condition: { kind: "metric", code: "actions", target: 8 } }]);
    drill.requiresAchievement = "threshold";
    drill.unlock = { kind: "currency", code: "gold", field: "amount", gt: NR(9) };
    expect(engine.achievementProgress(state, { actions: 8 })[0]!.unlocked).toBe(false);
    engine.evaluateAchievements(state, { actions: 8 });
    expect(engine.isUnlocked(state, drill)).toBe(false);
    gold.amount = NR(10);
    expect(engine.buyUpgrade(state, "drill")).toBe(true);
    expect(calls).toEqual(["threshold"]);
  });

  it("opens purchase gates immediately, counting paid units separately from a free starting mine", () => {
    const { state, engine, gold, mine, drill, calls } = setup([
      { code: "mining", condition: { kind: "producer", code: "mine", field: "bought", target: 2 } },
      { code: "drilling", condition: { kind: "upgrade", code: "drill", field: "amount", target: 1 } },
    ]);
    gold.amount = NR(100);
    drill.requiresAchievement = "mining";
    const forge = { ...mine, code: "forge", amount: NR(0), requiresAchievement: "drilling" };
    state.producers.push(forge);

    expect(engine.buyProducer(state, "mine")).toBe(true);
    expect(engine.upgradePurchaseBlock(state, drill)).toBe("locked");
    expect(engine.buyUpgrade(state, "drill")).toBe(false);
    expect(engine.producerPurchaseBlock(state, forge)).toBe("locked");
    expect(engine.buyProducer(state, "forge")).toBe(false);
    expect(N(gold.amount).toNumber()).toBe(90);
    expect(calls).toEqual([]);

    expect(engine.buyProducer(state, "mine", 2)).toBe(true);
    expect(engine.buyUpgrade(state, "drill")).toBe(true);
    expect(engine.buyProducer(state, "forge")).toBe(true);
    expect(calls).toEqual(["mining", "drilling"]);
  });

  it("sees gold before the autobuyer spends it and the resulting upgrade in the same tick", () => {
    const { state, engine, drill, gold, calls } = setup([
      { code: "funded", condition: tenGold },
      { code: "equipped", condition: { kind: "upgrade", code: "drill", field: "bought", target: 1 } },
    ]);
    state.upgrades.push({ ...drill, code: "bot", bought: NR(1), amount: NR(1), resetsOn: [], behaviors: [{ kind: "autobuyUpgrades" }] });
    drill.requiresAchievement = "funded";

    engine.tick(state);
    expect(N(gold.amount).toNumber()).toBe(0);
    expect(N(drill.bought).toNumber()).toBe(1);
    expect(calls).toEqual(["funded", "equipped"]);
  });

  it("only credits a successful prestige and checks the finishing run before its clock and gold reset", () => {
    const { engine, state, reset, gold, calls } = setup([
      { code: "first", condition: { kind: "prestige", code: "reset" } },
      { code: "fast", condition: { kind: "all", conditions: [tenGold, { kind: "prestige", code: "reset", withinMs: 1000 }] } },
    ]);
    expect(engine.performPrestige(state, reset)).toBe(false);
    engine.advance(state, 2000);
    expect(calls).toEqual([]);
    expect(engine.performPrestige(state, reset)).toBe(true);
    expect(calls).toEqual(["first"]);
    engine.advance(state, 1000);
    expect(engine.performPrestige(state, reset)).toBe(true);
    expect(N(gold.amount).toNumber()).toBe(0);
    expect(calls).toEqual(["first", "fast"]);
  });

  it("applies an offline unlock once, keeping the bonus after prestige and a saved-state round trip", () => {
    const { engine, state, reset, calls } = setup([
      {
        code: "funded",
        condition: tenGold,
        effects: [{ stage: 0, target: { kind: "producer", code: "mine", path: "produces.*.persec" }, type: "mult", func: linear(1) }],
      },
    ]);
    const report = engine.simulateOffline(state, 3000, { tickLengthMs: 1000 });
    expect(N(report.deltaCurrencies.gold!).toNumber()).toBe(10 + 20 + 20);
    expect(engine.performPrestige(state, reset)).toBe(true);
    const restored: GameState = JSON.parse(JSON.stringify(state));
    expect(restored.unlockedAchievements).toEqual(["funded"]);
    engine.advance(restored, 2000);
    expect(N(restored.currencies[0]!.amount).toNumber()).toBe(40);
    expect(N(restored.producers[0]!.produces[0]!.persec).toNumber()).toBe(10);
    expect(calls).toEqual(["funded"]);
  });
});
