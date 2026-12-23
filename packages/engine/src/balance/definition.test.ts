import { describe, expect, it } from "vitest";

import type { Achievement } from "../core/achievements";
import { type Currency, type Prestige, type Producer, ScaleOn, type Upgrade } from "../models/base";
import { N, NR } from "../nums";
import { MIN_CLICK_COOLDOWN_MS, resolveClickable, stateFromDefinition } from "./definition";
import type { GameDefinition } from "./definition";
import { runBalanceSim } from "./harness";
import { parseGameDefinition, validateGameDefinition } from "./validate-definition";

function baseDefinition(overrides: Partial<GameDefinition> = {}): GameDefinition {
  const primary: Currency = { code: "gold", name: "Gold", primary: true, amount: NR(0) };
  const producers: Producer[] = [];
  const prestiges: Prestige[] = [];
  const upgrades: Upgrade[] = [];

  return {
    meta: { id: "test", name: "Test", version: 1 },
    producers,
    currencies: [primary],
    prestiges,
    upgrades,
    ...overrides,
  };
}

describe("game definition achievements", () => {
  const milestone = { code: "test", condition: { kind: "currency", code: "gold", field: "amount", target: 10 } } satisfies Achievement;
  const scaling = { base: NR(10), coeff: NR(2), func: "geometric", scaleOn: ScaleOn.self };
  const mine = { code: "mine", name: "Mine", currencyCode: "gold", amount: NR(1), scaling, produces: [{ code: "gold", persec: NR(10) }], resetsOn: [] };

  it("preserves omitted and explicitly empty lists", () => {
    expect(stateFromDefinition(parseGameDefinition(baseDefinition())).achievements).toBeUndefined();
    expect(stateFromDefinition(parseGameDefinition(baseDefinition({ achievements: [] }))).achievements).toEqual([]);
  });

  it("loads an independent copy of the authored conditions without importing player progress", () => {
    const raw = { ...baseDefinition({ achievements: [milestone] }), unlockedAchievements: ["test"] };
    const def = parseGameDefinition(JSON.parse(JSON.stringify(raw)));
    const state = stateFromDefinition(def);
    expect(state.achievements).toEqual([milestone]);
    expect(state.achievements?.[0]?.condition).not.toBe(def.achievements?.[0]?.condition);
    expect(state.unlockedAchievements ?? []).toEqual([]);
  });

  it("reports shape errors instead of silently ignoring malformed achievement data", () => {
    const raw = { ...baseDefinition(), achievements: [{ code: "test" }] };
    expect(validateGameDefinition(raw)).toContainEqual(expect.objectContaining({ code: "invalidShape", path: ["achievements", 0, "condition"] }));
    expect(() => parseGameDefinition(raw)).toThrow(/achievements\.0\.condition/);
  });

  it("validates codes and condition references with the shared state checks", () => {
    const raw = baseDefinition({ achievements: [milestone, { ...milestone, condition: { ...milestone.condition, code: "missing" } }] });
    const issues = validateGameDefinition(raw);
    expect(issues).toContainEqual(expect.objectContaining({ code: "duplicateCode", path: ["achievements", 1, "code"] }));
    expect(issues).toContainEqual(expect.objectContaining({ code: "unknownCurrency", path: ["achievements", 1, "condition", "code"] }));
    expect(() => parseGameDefinition(raw)).toThrow(/achievements/);
  });

  it("reports the exact path of an unknown achievement inside a group", () => {
    const raw = baseDefinition({
      achievements: [{ code: "nested", condition: { kind: "all", conditions: [milestone.condition, { kind: "achievement", code: "missing" }] } }],
    });
    expect(validateGameDefinition(raw)).toContainEqual(expect.objectContaining({ code: "unknownAchievement", path: ["achievements", 0, "condition", "conditions", 1, "code"] }));
  });

  it("checks gates on producers and upgrades even when no achievement catalog is declared", () => {
    const raw = baseDefinition({
      producers: [{ ...mine, requiresAchievement: "test" }],
      upgrades: [{ code: "u", name: "Upgrade", currencyCode: "gold", scaling, effects: [], requiresAchievement: "test" }],
    });
    const issues = validateGameDefinition(raw);
    for (const group of ["producers", "upgrades"]) {
      expect(issues).toContainEqual(expect.objectContaining({ code: "unknownAchievement", path: [group, 0, "requiresAchievement"] }));
    }
    expect(validateGameDefinition({ ...raw, achievements: [milestone] })).toEqual([]);
  });

  it("checks achievement effect curves and references like other effects", () => {
    const raw = baseDefinition({
      achievements: [
        {
          ...milestone,
          effects: [
            {
              stage: 0,
              type: "mult",
              source: { kind: "currency", code: "missing", path: "amount" },
              target: { kind: "producer", code: "missing", path: "produces.0.persec" },
              func: { ...scaling, base: NR(0) },
            },
          ],
        },
      ],
    });
    const issues = validateGameDefinition(raw);
    const path = ["achievements", 0, "effects", 0];
    expect(issues).toContainEqual(expect.objectContaining({ code: "unknownCurrency", path: [...path, "source", "code"] }));
    expect(issues).toContainEqual(expect.objectContaining({ code: "unknownProducer", path: [...path, "target", "code"] }));
    expect(issues).toContainEqual(expect.objectContaining({ code: "outOfRange", path: [...path, "func", "base"] }));
  });

  it("counts taps through a gate above the first price, including the last tap before a decision", () => {
    const locked = { ...mine, amount: NR(0), requiresAchievement: milestone.code, scaling: { ...scaling, base: NR(5) } };
    const state = stateFromDefinition(baseDefinition({ achievements: [milestone], producers: [locked] }));
    runBalanceSim({
      state,
      bot: { id: "idle", decide: () => [] },
      clickable: { currencyCode: "gold", gain: 1, cooldownMs: 1000 },
      params: { durationMs: 9000, sampleIntervalMs: 500, tickLengthMs: 250 },
    });
    expect(N(state.currencies[0]!.amount).toNumber()).toBe(10);
    expect(state.unlockedAchievements).toEqual(["test"]);
  });

  it.each([false, true])("unlocks and applies its reward in a balance simulation (offline = %s)", (offline) => {
    const goal: Achievement = {
      ...milestone,
      effects: [{ stage: 0, type: "mult", target: { kind: "producer", code: "mine", path: "produces.0.persec" }, func: { ...scaling, base: NR(1) } }],
    };
    const def = parseGameDefinition(baseDefinition({ achievements: [goal], producers: [mine] }));
    const state = stateFromDefinition(def);
    const report = runBalanceSim({
      state,
      bot: { id: "idle", decide: () => [] },
      params: { durationMs: 2000, sampleIntervalMs: 500, tickLengthMs: 250 },
      jumpTo: offline ? () => 2000 : undefined,
    });
    expect(report.meta.validationErrors).toEqual([]);
    expect(state.unlockedAchievements).toEqual(["test"]);
    expect(N(state.currencies[0]!.amount).toNumber()).toBe(30); // 10 gold in the first second, 20 after the reward.
    expect(stateFromDefinition(def).unlockedAchievements ?? []).toEqual([]);
  });
});

describe("resolveClickable", () => {
  it("defaults to the primary currency, +1 gain and a 1000ms cooldown", () => {
    const def = baseDefinition();
    expect(resolveClickable(def)).toEqual({ currencyCode: "gold", gain: 1, cooldownMs: 1000 });
  });

  it("honors an explicit currency, gain and cooldown", () => {
    const other: Currency = { code: "gems", name: "Gems", amount: NR(0) };
    const def = baseDefinition({
      currencies: [{ code: "gold", name: "Gold", primary: true, amount: NR(0) }, other],
      clickable: { currencyCode: "gems", gain: 5, cooldownMs: 2500 },
    });

    expect(resolveClickable(def)).toEqual({ currencyCode: "gems", gain: 5, cooldownMs: 2500 });
  });

  it("is undefined when the definition has no primary currency", () => {
    const def = baseDefinition({ currencies: [{ code: "gold", name: "Gold", amount: NR(0) }] });
    expect(resolveClickable(def)).toBeUndefined();
  });

  it("is undefined when clickable.currencyCode names a currency the definition does not carry", () => {
    const def = baseDefinition({ clickable: { currencyCode: "unknown" } });
    expect(resolveClickable(def)).toBeUndefined();
  });
});

describe("parseGameDefinition — clickable", () => {
  it("accepts a definition without clickable, and one with every field valid", () => {
    expect(() => parseGameDefinition(baseDefinition())).not.toThrow();
    expect(() => parseGameDefinition(baseDefinition({ clickable: { currencyCode: "gold", gain: 2, cooldownMs: 500 } }))).not.toThrow();
  });

  it("rejects an unknown clickable.currencyCode", () => {
    expect(() => parseGameDefinition(baseDefinition({ clickable: { currencyCode: "unknown" } }))).toThrow(/clickable.currencyCode/);
  });

  it("rejects a non-positive gain", () => {
    expect(() => parseGameDefinition(baseDefinition({ clickable: { gain: 0 } }))).toThrow(/clickable.gain/);
    expect(() => parseGameDefinition(baseDefinition({ clickable: { gain: -1 } }))).toThrow(/clickable.gain/);
    expect(() => parseGameDefinition(baseDefinition({ clickable: { gain: Number.POSITIVE_INFINITY } }))).toThrow(/clickable.gain/);
  });

  it("rejects a cooldown below MIN_CLICK_COOLDOWN_MS", () => {
    expect(() => parseGameDefinition(baseDefinition({ clickable: { cooldownMs: MIN_CLICK_COOLDOWN_MS - 1 } }))).toThrow(/clickable.cooldownMs/);
    expect(() => parseGameDefinition(baseDefinition({ clickable: { cooldownMs: MIN_CLICK_COOLDOWN_MS } }))).not.toThrow();
  });
});
