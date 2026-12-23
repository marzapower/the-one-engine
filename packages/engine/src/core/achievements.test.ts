import { describe, expect, it } from "vitest";

import { AchievementSchema, parseGameState } from "../models/schema";
import { N, NR } from "../nums";
import { createInitialState } from "../state";
import { type Achievement, achievementProgress, evaluateAchievements } from "./achievements";
import { Engine } from "./engine";
import { validateBootstrap } from "./validation";

const threshold: Achievement = { code: "threshold", condition: { kind: "metric", code: "actions", target: 8 } };

describe("achievement catalog", () => {
  it("leaves games without achievements untouched", () => {
    const state = createInitialState();
    expect(evaluateAchievements(state)).toEqual([]);
    expect(achievementProgress(state)).toEqual([]);
    expect(state).toEqual(createInitialState());
  });

  it("resolves chains in the same checkpoint and ignores retired save keys in counts", () => {
    const state = createInitialState();
    state.unlockedAchievements = ["retired"];
    state.achievements = [{ code: "two", condition: { kind: "count", target: 2 } }, { code: "dependent", condition: { kind: "achievement", code: "threshold" } }, threshold];
    expect(evaluateAchievements(state, { actions: 7 })).toEqual([]);
    const fork = { ...state };
    expect(evaluateAchievements(fork, { actions: 8 }).map((a) => a.code)).toEqual(["threshold", "dependent", "two"]);
    expect(state.unlockedAchievements).toEqual(["retired"]);
    expect(evaluateAchievements(fork, { actions: 8 })).toEqual([]);
    expect(fork.unlockedAchievements).toEqual(["retired", "threshold", "dependent", "two"]);
  });

  it("does not mistake an absent metric or entity for zero, or read inherited keys", () => {
    const state = createInitialState();
    state.achievements = [
      { code: "absent", condition: { kind: "currency", code: "missing", field: "amount", op: "eq", target: 0 } },
      { code: "own-key", condition: { kind: "metric", code: "constructor", op: "lte", target: 0 } },
    ];
    expect(evaluateAchievements(state, {})).toEqual([]);
    expect(achievementProgress(state, {})[0]?.current).toBeUndefined();
    expect(evaluateAchievements(state, { constructor: 0 }).map((a) => a.code)).toEqual(["own-key"]);
  });

  it("keeps live progress separate from the durable award and supports huge thresholds", () => {
    const state = createInitialState();
    state.achievements = [
      {
        code: "huge",
        secret: true,
        condition: {
          kind: "all",
          conditions: [
            { kind: "currency", code: "dust", field: "earned", target: "1e1000" },
            { kind: "any", conditions: [threshold.condition, { kind: "metric", code: "errors", op: "eq", target: 0 }] },
          ],
        },
      },
    ];
    state.currencies = [{ code: "dust", name: "Dust", amount: NR(0), earned: NR("1e1000") }];
    const [report] = achievementProgress(state);
    expect(report).toEqual({ code: "huge", secret: true, unlocked: false, current: NR(1), target: NR(2) });
    expect(evaluateAchievements(state, { errors: 0 })).toHaveLength(1);
    const parsed = parseGameState(state);
    expect(parsed.valid).toBe(true);
    expect(parsed.data?.achievements).toEqual(state.achievements);
    const restored = achievementProgress(parsed.data!)[0]!;
    expect(N(restored.current!).eq(1)).toBe(true);
    expect(restored.unlocked).toBe(true);
    expect(evaluateAchievements(parsed.data!, { actions: 8 })).toEqual([]);
  });

  it("uses the supplied state's counters during automatic checks, but never fires on reads", () => {
    const state = createInitialState();
    state.achievements = [threshold];
    const calls: string[] = [];
    const engine = new Engine(100, { achievementMetrics: (s) => ({ actions: s.stats.ticks }), onAchievement: (_, a) => calls.push(a.code) });
    engine.advance(state, 700);
    expect(N(engine.achievementProgress(state)[0]!.current!).eq(7)).toBe(true);
    engine.achievementProgress(state, { actions: 8 });
    expect(calls).toEqual([]);
    engine.advance(state, 300);
    expect(calls).toEqual(["threshold"]);
  });

  it("rejects malformed condition groups, duplicate save keys and bad references", () => {
    const state = createInitialState();
    expect(AchievementSchema.safeParse({ code: "empty", condition: { kind: "all", conditions: [] } }).success).toBe(false);
    expect(parseGameState({ ...state, unlockedAchievements: ["a", "a"] }).valid).toBe(false);
    state.achievements = [
      threshold,
      threshold,
      {
        code: "bad",
        condition: {
          kind: "any",
          conditions: [
            { kind: "achievement", code: "missing" },
            { kind: "prestige", code: "reset" },
            { kind: "metric", code: "steps", target: "oops" },
          ],
        },
      },
    ];
    const { errors } = validateBootstrap(state, new Engine().services);
    expect(errors).toHaveLength(4);
  });
});
