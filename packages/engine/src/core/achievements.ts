import type { Effect } from "../models/base";
import { type GenericNumberInput, N, NR, type Numerus } from "../nums";
import type { GameState } from "../state";

/** Plain data only. Large thresholds may use a numeric string or NR(). */
type Threshold = { target: number | string | Numerus; op?: "gte" | "lte" | "eq" };

export type AchievementCondition =
  | ({ kind: "currency"; code: string; field: "amount" | "earned" } & Threshold)
  | ({ kind: "producer" | "upgrade"; code: string; field: "amount" | "bought" } & Threshold)
  | ({ kind: "metric"; code: string } & Threshold)
  | { kind: "prestige"; code: string; withinMs?: number }
  | { kind: "achievement"; code: string }
  | { kind: "count"; target: number }
  | { kind: "all" | "any"; conditions: AchievementCondition[] };

export interface Achievement {
  /** Stable save key, independent of title or position in the catalog. */
  code: string;
  condition: AchievementCondition;
  /** A hint to the host to hide details until earned. */
  secret?: boolean;
  /** Persistent modifiers driven by one unit, just like holding one unit of a currency. */
  effects?: Effect[];
}

/** A snapshot supplied by a host. Missing metrics never satisfy a comparison, even against zero. */
export type AchievementMetrics = Readonly<Record<string, GenericNumberInput>>;

export interface AchievementProgress {
  code: string;
  unlocked: boolean;
  secret: boolean;
  /** Live value, even after a reset. Undefined for missing inputs. Groups count matching children. */
  current: Numerus | undefined;
  target: Numerus;
}

interface Snapshot {
  state: GameState;
  metrics?: AchievementMetrics;
  unlocked: Set<string>;
  count: number;
  prestigeCode?: string;
}

/** Active rewards in catalog order. Earn order never changes the economy. */
export function achievementEffects(state: GameState): Effect[] {
  if (!state.achievements?.length || !state.unlockedAchievements?.length) return [];
  const unlocked = new Set(state.unlockedAchievements);
  return state.achievements.flatMap((goal) => (goal.effects && unlocked.has(goal.code) ? goal.effects : []));
}

function snapshot(state: GameState, metrics?: AchievementMetrics, prestigeCode?: string): Snapshot {
  const unlocked = new Set(state.unlockedAchievements);
  // Retain retired codes in saves, but never let them satisfy a collection threshold.
  const count = state.achievements?.filter((a) => unlocked.has(a.code)).length ?? 0;
  return { state, metrics, unlocked, count, prestigeCode };
}

function measure(rule: AchievementCondition, view: Snapshot): { current?: GenericNumberInput; target: GenericNumberInput; met: boolean } {
  const { state, metrics, unlocked } = view;
  let current: GenericNumberInput | undefined;
  switch (rule.kind) {
    case "all":
    case "any": {
      const target = rule.kind === "any" ? 1 : rule.conditions.length;
      const matches = rule.conditions.reduce((n, child) => n + Number(measure(child, view).met), 0);
      return { current: matches, target, met: matches >= target && target > 0 };
    }
    case "achievement": {
      const met = unlocked.has(rule.code);
      return { current: Number(met), target: 1, met };
    }
    case "prestige": {
      const elapsed = state.prestigeRuns?.[rule.code]?.elapsedMs ?? 0;
      const met = view.prestigeCode === rule.code && (rule.withinMs === undefined || elapsed <= rule.withinMs);
      return { current: Number(met), target: 1, met };
    }
    case "count":
      return { current: view.count, target: rule.target, met: view.count >= rule.target };
    case "metric":
      current = metrics && Object.hasOwn(metrics, rule.code) ? metrics[rule.code] : undefined;
      break;
    case "currency": {
      const currency = state.currencies.find((c) => c.code === rule.code);
      if (currency) current = currency[rule.field] ?? currency.amount;
      break;
    }
    case "producer":
    case "upgrade": {
      const entities = rule.kind === "producer" ? state.producers : state.upgrades;
      current = entities.find((e) => e.code === rule.code)?.[rule.field];
      break;
    }
  }
  const value = current === undefined ? undefined : N(current);
  const target = N(rule.target);
  const met = !!value && value.isFinite() && target.isFinite() && (rule.op === "lte" ? value.lte(target) : rule.op === "eq" ? value.eq(target) : value.gte(target));
  return { current, target, met };
}

/** Read-only, safe for rendering. Reading a goal never awards it. */
export function achievementProgress(state: GameState, metrics?: AchievementMetrics): AchievementProgress[] {
  const view = snapshot(state, metrics);
  return (state.achievements ?? []).map(({ code, condition, secret }) => {
    const { current, target } = measure(condition, view);
    return { code, unlocked: view.unlocked.has(code), secret: !!secret, current: current === undefined ? undefined : NR(current), target: NR(target) };
  });
}

/**
 * Latch all newly satisfied conditions. Repeat only when a new code could
 * unlock a dependent goal. Each pass that repeats consumes at least one code.
 * The ledger is copy-on-write so a shallow preview cannot mutate its parent.
 */
export function evaluateAchievements(state: GameState, metrics?: AchievementMetrics, prestigeCode?: string): Achievement[] {
  if (!state.achievements?.length) return [];
  const view = snapshot(state, metrics, prestigeCode);
  const earned: Achievement[] = [];
  let previous: number;
  do {
    previous = earned.length;
    for (const goal of state.achievements) {
      if (view.unlocked.has(goal.code) || !measure(goal.condition, view).met) continue;
      view.unlocked.add(goal.code);
      view.count++;
      earned.push(goal);
    }
  } while (earned.length !== previous && view.count < state.achievements.length);
  if (earned.length) state.unlockedAchievements = [...view.unlocked];
  return earned;
}
