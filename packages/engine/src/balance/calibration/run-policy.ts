import type { Engine } from "../../core/engine";
import { continuousPrestigeGain, rateRulePrestige } from "../../core/prestige-run";
import { isUnlocked, upgradePurchaseBlock } from "../../core/purchase";
import type { Prestige } from "../../models/base";
import { type Decimal, N } from "../../nums";
import type { GameState } from "../../state";
import type { BotContext, BotIntent, BotPolicy, GameMove } from "../types";
import { type PresenceProfile, isOpen, isVisit } from "./presence";
import type { ShopOrder } from "./types";

/**
 * When the policy prestiges: `rate` follows the engine's rate rule, `target`
 * fires at a delivered gain, `bestRate` looks ahead and fires at the visit with
 * the most delivered gain per hour of run, `estimateRate` decides like a player
 * who only knows this run and the previous ones (see `createRunPolicy`).
 */
export type CalibrationPrestigeRule =
  | { kind: "rate"; minRunMs?: number; drop?: number }
  | { kind: "target"; minGain: number }
  | {
      kind: "bestRate";
      /** How far to look ahead, as a multiple of the time the run has lasted so far (default 1). */
      horizonFactor?: number;
      /** Least time to look ahead, in ms (default 3 600 000). */
      minHorizonMs?: number;
    }
  | { kind: "estimateRate" };

/**
 * Plays the run on from a copy of `state` at `tSimMs`, the same way but
 * without prestiging, for `durationMs`, and calls `onVisit` at every later
 * visit with the copy and its engine. Provided by `simulateOrder`.
 */
export type RunLookahead = (state: GameState, tSimMs: number, durationMs: number, onVisit: (state: GameState, engine: Engine, tSimMs: number) => void) => void;

/** What the game does by itself while the page is open, without the player visiting. */
export interface RunAutomation {
  /** Moves the game performs by itself while the page is open. */
  moves?: (state: GameState) => ReadonlySet<string>;
  /** Producers (in `producerCurrency`) the game buys at max by itself while the page is open. */
  producers?: (state: GameState) => ReadonlySet<string>;
}

/**
 * Which producers of `producerCurrency` the policy buys at a visit: `all`
 * (buy max from the highest unlocked one down, the historical behaviour),
 * `top` (only the highest unlocked one that can be paid now), `top-unlocked`
 * (wait for the highest unlocked tier instead of buying a lower one), `save` (none,
 * until a move or a prestige of the policy fires in the run; from then on
 * `top`).
 */
export type ProducerMode = "all" | "top" | "top-unlocked" | "save";

export interface RunPolicyOptions {
  /** Time between two visits of the policy, a multiple of 60 000 ms. */
  visitMs: number;
  prestigeCode: string;
  prestigeRule: CalibrationPrestigeRule;
  /** Codes of the moves, in the order they are tried. */
  movePriority: string[];
  /** Producers paid in this currency are bought at buy max, from the highest open one. */
  producerCurrency: string;
  /** The player's presence; absent = a visit every `visitMs`, as before. */
  presence?: PresenceProfile;
  automation?: RunAutomation;
  /**
   * While true, the prestige waits: in this visit the moves come first (a choice
   * of the game, e.g. a move worth more than the prestige right now). Asked at
   * every decision; the held visit skips the prestige, resets the `bestRate` plan
   * and lets the moves that lower the pending gain through.
   */
  holdPrestige?: (state: GameState) => boolean;
  /** How the producers are bought at step (4). Default `all`. */
  producerMode?: ProducerMode;
  /**
   * Other prestiges the policy takes, each with its rule (`rate` or `target`
   * only), tried after `prestigeCode` at step (2). A prestige that is not
   * listed is never performed by the policy.
   */
  otherPrestiges?: Record<string, CalibrationPrestigeRule>;
  /**
   * What step (1) does with the prestige-currency upgrades outside the order:
   * `none` (default) leaves them; `cheapest` buys the cheapest affordable one,
   * again and again within the budget (a player who spends what the prestige
   * pays). The planner's continuation uses `cheapest` without an order.
   */
  shopFallback?: "none" | "cheapest";
  /** With `cheapest`: only these upgrade codes are considered (default: every upgrade paid in a prestige currency). */
  fallbackCodes?: ReadonlySet<string>;
}

const MODES: readonly ProducerMode[] = ["all", "top", "top-unlocked", "save"];

/** Budget of the pools spent within one visit: the state does not change until the harness applies the intents. */
export type PoolBudget = Map<string, Decimal>;

function poolBudgetOf(state: GameState, budget: PoolBudget, code: string): Decimal {
  let value = budget.get(code);
  if (value === undefined) {
    value = N(state.currencies.find((c) => c.code === code)?.amount ?? 0);
    budget.set(code, value);
  }
  return value;
}

/**
 * Step (1) of a visit: the next items of `order` that can be paid now, in
 * order, stopping at the first one that cannot (locked, maxed, or not
 * affordable within `budget`). The cursor is read from `bought`, so a dropped
 * intent never desynchronises the order. Only the main cost line is budgeted.
 */
export function shopOrderIntents(state: GameState, engine: Engine, order: ShopOrder, budget: PoolBudget = new Map()): BotIntent[] {
  const intents: BotIntent[] = [];
  const planned = new Map<string, number>();
  for (const item of order) {
    const upgrade = state.upgrades.find((u) => u.code === item.code);
    if (!upgrade) throw new Error(`calibration order refers to unknown upgrade "${item.code}"`);
    const pending = planned.get(item.code) ?? 0;
    const bought = N(upgrade.bought).toNumber();
    if (bought >= item.level) continue; // already owned (a dropped intent, or an earlier visit)
    if (bought + pending + 1 !== item.level) break; // an earlier level is still missing

    let cost: Decimal;
    if (pending === 0) {
      if (upgradePurchaseBlock(engine, state, upgrade) !== null) break;
      cost = N(engine.costToBuyNext(upgrade, 1));
    } else {
      if (
        upgrade.max &&
        N(upgrade.amount)
          .add(pending + 1)
          .gt(N(upgrade.max))
      )
        break;
      if (!isUnlocked(state, upgrade)) break;
      cost = N(engine.costToBuyNext(upgrade, pending + 1)).sub(N(engine.costToBuyNext(upgrade, pending)));
    }
    const left = poolBudgetOf(state, budget, upgrade.currencyCode);
    if (left.lt(cost)) break;
    budget.set(upgrade.currencyCode, left.sub(cost));
    planned.set(item.code, pending + 1);
    intents.push({ kind: "buyUpgrade", code: item.code });
  }
  return intents;
}

/**
 * Step (4) of a visit: buy max of the producers paid in `currencyCode`, from
 * the highest unlocked one down (`all`) or only the highest one that can be
 * paid now (`top`), or wait for the highest unlocked one (`top-unlocked`);
 * `allowed` restricts the codes (automation). Shares
 * `budget` with the shop step.
 */
export function producerIntents(
  state: GameState,
  engine: Engine,
  currencyCode: string,
  mode: Exclude<ProducerMode, "save"> = "all",
  allowed?: ReadonlySet<string>,
  budget: PoolBudget = new Map(),
): BotIntent[] {
  const intents: BotIntent[] = [];
  for (const producer of [...state.producers].reverse()) {
    if (producer.currencyCode !== currencyCode || !isUnlocked(state, producer)) continue;
    if (allowed && !allowed.has(producer.code)) continue;
    const left = poolBudgetOf(state, budget, producer.currencyCode);
    const amount = Math.floor(N(engine.maxBuyableAmount(producer, { amount: left })).toNumber());
    if (amount <= 0) {
      if (mode === "top-unlocked") break;
      continue;
    }
    budget.set(producer.currencyCode, left.sub(N(engine.costToBuyNext(producer, amount))));
    intents.push({ kind: "buyProducer", code: producer.code, amount });
    if (mode !== "all") break;
  }
  return intents;
}

/** The ready moves of `priority` (only those in `allowed`, when given), in priority order. */
export function readyMoveIntents(
  state: GameState,
  engine: Engine,
  priority: string[],
  moves: GameMove[],
  allowed?: ReadonlySet<string>,
  skip?: (code: string) => boolean,
): BotIntent[] {
  const intents: BotIntent[] = [];
  for (const code of priority) {
    if (allowed && !allowed.has(code)) continue;
    const move = moves.find((m) => m.code === code);
    if (move?.ready(state, engine) && !skip?.(code)) intents.push({ kind: "move", code });
  }
  return intents;
}

/**
 * What the game does by itself in an open minute without a visit: the ready
 * moves the automation covers; if none, the producers it covers at buy max.
 */
export function automationIntents(
  state: GameState,
  engine: Engine,
  automation: RunAutomation | undefined,
  movePriority: string[],
  moves: GameMove[],
  producerCurrency: string,
): BotIntent[] {
  const autoMoves = automation?.moves?.(state);
  if (autoMoves) {
    const intents = readyMoveIntents(state, engine, movePriority, moves, autoMoves);
    if (intents.length > 0) return intents;
  }
  const autoProducers = automation?.producers?.(state);
  return autoProducers ? producerIntents(state, engine, producerCurrency, "all", autoProducers) : [];
}

/** Cap on the fallback purchases of one visit. */
const CHEAPEST_PER_VISIT = 8;

/**
 * The cheapest affordable upgrade paid in a prestige currency, bought again
 * and again (levels or other upgrades) within the budget, `exclude`d codes
 * left alone and, when `only` is given, codes outside it too. At most
 * `CHEAPEST_PER_VISIT` intents.
 */
export function cheapestShopIntents(state: GameState, engine: Engine, exclude: ReadonlySet<string>, budget: PoolBudget = new Map(), only?: ReadonlySet<string>): BotIntent[] {
  const prestigeCurrencies = new Set(state.prestiges.map((p) => p.currencyCode));
  const intents: BotIntent[] = [];
  const planned = new Map<string, number>();
  while (intents.length < CHEAPEST_PER_VISIT) {
    let cheapest: { code: string; currencyCode: string; cost: Decimal } | undefined;
    for (const upgrade of state.upgrades) {
      if (!prestigeCurrencies.has(upgrade.currencyCode) || exclude.has(upgrade.code)) continue;
      if (only && !only.has(upgrade.code)) continue;
      const pending = planned.get(upgrade.code) ?? 0;
      if (pending === 0) {
        if (upgradePurchaseBlock(engine, state, upgrade) !== null) continue;
      } else {
        if (!isUnlocked(state, upgrade)) continue;
        if (upgrade.max !== undefined && N(upgrade.bought).add(pending).gte(N(upgrade.max))) continue;
      }
      const cost = N(engine.costToBuyNext(upgrade, pending + 1)).sub(pending === 0 ? N(0) : N(engine.costToBuyNext(upgrade, pending)));
      if (cost.lte(0) || poolBudgetOf(state, budget, upgrade.currencyCode).lt(cost)) continue;
      if (!cheapest || cost.lt(cheapest.cost)) cheapest = { code: upgrade.code, currencyCode: upgrade.currencyCode, cost };
    }
    if (!cheapest) break;
    budget.set(cheapest.currencyCode, poolBudgetOf(state, budget, cheapest.currencyCode).sub(cheapest.cost));
    planned.set(cheapest.code, (planned.get(cheapest.code) ?? 0) + 1);
    intents.push({ kind: "buyUpgrade", code: cheapest.code });
  }
  return intents;
}

/** True when a `rate` or `target` rule fires now (the stateless rules). */
export function statelessRuleFires(engine: Engine, state: GameState, prestige: Prestige, rule: CalibrationPrestigeRule): boolean {
  if (rule.kind === "rate") return rateRulePrestige(engine, state, prestige, { minRunMs: rule.minRunMs, drop: rule.drop });
  if (rule.kind === "target") return engine.prestigeGain(state, prestige).gte(rule.minGain);
  throw new Error(`createRunPolicy: the ${rule.kind} rule keeps a state of its own and works for the main prestige only`);
}

/**
 * The generic run played during a calibration. Each visit, in order:
 * (1) buys the shop items of `order` while the next one can be paid, stopping
 * at the first one that cannot; (2) prestiges when the rule says so (unless `holdPrestige` holds it), and then
 * returns only the purchases and the prestige; (3) uses the ready moves in
 * `movePriority` and, if any is ready, ends the visit (the harness decides again
 * right after the moves); (4) buys the producers of `producerCurrency` at buy max,
 * from the highest unlocked one, as `producerMode` says. The shop step also
 * buys the cheapest affordable prestige-currency upgrades when `shopFallback`
 * is `cheapest`.
 *
 * With `presence` the harness calls `decide` every minute: a closed page decides
 * nothing; a visit runs the four steps; an open minute without a visit only runs
 * `automation` (the ready moves it covers, else the producers it covers), never
 * the shop nor the prestige.
 *
 * The cursor into the order is read from the state (`bought`) at every visit,
 * so a dropped intent never desynchronises the policy. Within one visit the
 * state does not change, so the budget of each pool is tracked here; only the
 * main cost line of an item is budgeted (the harness drops what it cannot pay).
 */
export function createRunPolicy(opts: RunPolicyOptions, order: ShopOrder, moves: GameMove[], lookahead?: RunLookahead): BotPolicy {
  const moveByCode = new Map(moves.map((move) => [move.code, move]));
  if (opts.prestigeRule.kind === "bestRate" && !lookahead) throw new Error("createRunPolicy: the bestRate prestige rule needs a lookahead");
  const producerMode = opts.producerMode ?? "all";
  if (!MODES.includes(producerMode)) throw new Error(`createRunPolicy: unknown producerMode "${String(producerMode)}"`);
  for (const [code, rule] of Object.entries(opts.otherPrestiges ?? {})) {
    if (rule.kind === "bestRate" || rule.kind === "estimateRate") throw new Error(`createRunPolicy: otherPrestiges.${code} cannot use the ${rule.kind} rule`);
  }
  /** Start of the current run, and the gain `bestRate` waits for in it (null: not planned yet). */
  let runStartMs = 0;
  let plan: { gain: number; atMs: number } | null = null;
  /** `estimateRate`: the pending gain (no floor) at the last visit of this run, and whether the policy is waiting for the next unit. */
  let lastSeen: { tMs: number; gain: number } | null = null;
  let waiting = false;
  /** `save`: no producers until a move or a prestige of the policy fires. */
  let saving = producerMode === "save";
  const orderCodes = new Set(order.map((item) => item.code));

  /**
   * `estimateRate`, what a player sees: the pending gain now (with its fraction)
   * and how fast it grew since the last visit. With E the time into the run and
   * g the whole gain now, the next unit comes in Δ = (g + 1 − pending) / speed;
   * waiting pays when (g + 1) / (E + Δ) > g / E. Without a speed yet (first
   * look, or the gain fell since) it waits one visit; a gain that does not grow
   * fires.
   */
  const estimateFires = (state: GameState, engine: Engine, prestige: GameState["prestiges"][number], tSimMs: number): boolean => {
    const gain = Math.floor(engine.prestigeGain(state, prestige).toNumber());
    const pending = continuousPrestigeGain(engine, state, prestige).toNumber();
    const before = lastSeen;
    lastSeen = { tMs: tSimMs, gain: pending };
    waiting = false;
    if (!(gain >= 1)) return false;
    if (!before || before.gain >= pending) {
      // No speed to read: look once more at the next visit, unless the gain stands still.
      if (before && before.gain === pending) return true;
      waiting = true;
      return false;
    }
    const speed = (pending - before.gain) / (tSimMs - before.tMs);
    const runMs = Math.max(tSimMs - runStartMs, 1);
    const next = Math.floor(pending) + 1;
    const wait = (next - pending) / speed;
    if (next / (runMs + wait) > gain / runMs) {
      waiting = true;
      return false;
    }
    return true;
  };

  /** While `estimateRate` waits for the next unit, a move that would lower the pending gain (a reset) is skipped. */
  const lowersGain = (state: GameState, engine: Engine, code: string, held: boolean): boolean => {
    const prestige = state.prestiges.find((p) => p.code === opts.prestigeCode);
    const move = moveByCode.get(code);
    if (held || !waiting || !prestige || !move) return false;
    const copy = structuredClone(state);
    if (!move.apply(copy, engine)) return false;
    const copyPrestige = copy.prestiges.find((p) => p.code === prestige.code)!;
    return continuousPrestigeGain(engine, copy, copyPrestige).lt(continuousPrestigeGain(engine, state, prestige));
  };

  /**
   * `bestRate`: the first time the prestige pays, plays the run on and picks the
   * visit with the most gain per hour of run, "now" included (ties: the
   * earliest). Then fires as soon as that gain is reached, or at the first
   * paying visit past the planned time.
   */
  const bestRateFires = (
    rule: Extract<CalibrationPrestigeRule, { kind: "bestRate" }>,
    state: GameState,
    engine: Engine,
    prestige: GameState["prestiges"][number],
    tSimMs: number,
  ): boolean => {
    const gain = engine.prestigeGain(state, prestige).toNumber();
    if (!(gain >= 1)) return false;
    if (!plan) {
      const elapsed = tSimMs - runStartMs;
      let best = { gain, atMs: tSimMs, rate: gain / Math.max(elapsed, 1) };
      const horizon = Math.max(elapsed * (rule.horizonFactor ?? 1), rule.minHorizonMs ?? 3_600_000);
      lookahead!(state, tSimMs, horizon, (copy, copyEngine, t) => {
        const prestigeThere = copy.prestiges.find((p) => p.code === prestige.code);
        if (!prestigeThere) return;
        const g = copyEngine.prestigeGain(copy, prestigeThere).toNumber();
        const rate = g / Math.max(t - runStartMs, 1);
        if (g >= 1 && rate > best.rate) best = { gain: g, atMs: t, rate };
      });
      plan = { gain: best.gain, atMs: best.atMs };
    }
    return gain >= plan.gain || tSimMs > plan.atMs;
  };

  const mainRuleFires = (state: GameState, engine: Engine, prestige: Prestige, tSimMs: number): boolean => {
    const rule = opts.prestigeRule;
    if (rule.kind === "bestRate") return bestRateFires(rule, state, engine, prestige, tSimMs);
    if (rule.kind === "estimateRate") return estimateFires(state, engine, prestige, tSimMs);
    return statelessRuleFires(engine, state, prestige, rule);
  };

  /** (2) The prestige to perform now, if any: the main one by its rule, then the others by theirs. */
  const prestigeToTake = (state: GameState, engine: Engine, tSimMs: number): Prestige | undefined => {
    const main = state.prestiges.find((p) => p.code === opts.prestigeCode);
    if (main && mainRuleFires(state, engine, main, tSimMs)) return main;
    for (const [code, rule] of Object.entries(opts.otherPrestiges ?? {})) {
      const prestige = state.prestiges.find((p) => p.code === code);
      if (prestige && statelessRuleFires(engine, state, prestige, rule)) return prestige;
    }
    return undefined;
  };

  return {
    id: "calibration-run",
    decide({ state, engine, tSimMs }: BotContext): BotIntent[] {
      const presence = opts.presence;
      if (presence && !isVisit(presence, tSimMs)) {
        // Closed page: nothing. Open between two visits: only what the game does by itself.
        if (!isOpen(presence, tSimMs)) return [];
        return automationIntents(state, engine, opts.automation, opts.movePriority, moves, opts.producerCurrency);
      }

      const budget: PoolBudget = new Map();
      // (1) Shop items, in order, up to the first one that is blocked; then, if asked, the cheapest of the rest.
      const intents: BotIntent[] = shopOrderIntents(state, engine, order, budget);
      if (opts.shopFallback === "cheapest") intents.push(...cheapestShopIntents(state, engine, orderCodes, budget, opts.fallbackCodes));

      // (2) Prestige, unless the game holds it for this visit.
      const held = opts.holdPrestige?.(state) ?? false;
      if (held) plan = null;
      const prestige = held ? undefined : prestigeToTake(state, engine, tSimMs);
      if (prestige) {
        runStartMs = tSimMs;
        plan = null;
        lastSeen = null;
        waiting = false;
        saving = false;
        return [...intents, { kind: "prestige", code: prestige.code }];
      }

      // (3) Moves, then (4) producers only when no move is ready.
      const moveIntents = readyMoveIntents(state, engine, opts.movePriority, moves, undefined, (code) => lowersGain(state, engine, code, held));
      if (moveIntents.length > 0) {
        saving = false;
        return [...intents, ...moveIntents];
      }
      if (saving) return intents;
      return [...intents, ...producerIntents(state, engine, opts.producerCurrency, producerMode === "save" ? "top" : producerMode, undefined, budget)];
    },
  };
}
