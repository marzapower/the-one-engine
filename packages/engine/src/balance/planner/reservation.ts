import type { Engine } from "../../core/engine";
import { upgradePurchaseBlock } from "../../core/purchase";
import { N } from "../../nums";
import type { GameState } from "../../state";
import { type PresenceProfile, isVisit } from "../calibration/presence";
import { applyBotIntent } from "../harness";
import type { BotIntent, BotPolicy, GameMove } from "../types";

/** A commitment to reach a bought level, normally the next one when chosen. */
export interface UpgradeReservation {
  code: string;
  level: number;
}

/** A completed, missing, capped or newly locked target no longer reserves anything. */
export function activeReservation(state: GameState, engine: Engine, reservation: UpgradeReservation | undefined): UpgradeReservation | undefined {
  if (!reservation) return undefined;
  const upgrade = state.upgrades.find((u) => u.code === reservation.code);
  if (!upgrade || N(upgrade.bought).gte(reservation.level)) return undefined;
  const block = upgradePurchaseBlock(engine, state, upgrade);
  return block === null || block === "unaffordable" ? reservation : undefined;
}

/** Every pool with a positive cost, including extra currencies or producer stocks. */
export function reservationPools(state: GameState, engine: Engine, reservation: UpgradeReservation | undefined): ReadonlySet<string> {
  const target = activeReservation(state, engine, reservation);
  const upgrade = target && state.upgrades.find((u) => u.code === target.code);
  return new Set(
    upgrade
      ? engine
          .costLinesToBuyNext(upgrade, 1)
          .filter((line) => N(line.cost).gt(0))
          .map((line) => line.currencyCode)
      : [],
  );
}

/** Reserve purchase budgets; moves and prestiges keep their real rules and costs. */
export function reservePurchases(state: GameState, engine: Engine, intents: BotIntent[], reservation: UpgradeReservation | undefined): BotIntent[] {
  const pools = reservationPools(state, engine, reservation);
  if (pools.size === 0) return intents;
  return intents.filter((intent) => {
    if (intent.kind !== "buyProducer" && intent.kind !== "buyUpgrade") return true;
    const entity = (intent.kind === "buyProducer" ? state.producers : state.upgrades).find((e) => e.code === intent.code);
    if (!entity) return false;
    return !engine.costLinesToBuyNext(entity, intent.kind === "buyProducer" ? intent.amount : 1).some((line) => N(line.cost).gt(0) && pools.has(line.currencyCode));
  });
}

/** Buy one level when the commitment can be paid, without changing the supplied state. */
export function reservationPurchase(state: GameState, engine: Engine, reservation: UpgradeReservation | undefined): BotIntent[] {
  const target = activeReservation(state, engine, reservation);
  const upgrade = target && state.upgrades.find((u) => u.code === target.code);
  return upgrade && upgradePurchaseBlock(engine, state, upgrade) === null ? [{ kind: "buyUpgrade", code: upgrade.code }] : [];
}

/**
 * The same commitment used by the planner and its rollout continuation.
 * Between visits, automatic actions are left intact: saving is not an
 * implicit ability to switch the game's automation off.
 */
export function withUpgradeReservation(
  inner: BotPolicy,
  reservation: UpgradeReservation | undefined,
  moves: GameMove[],
  presence?: PresenceProfile,
  onPurchased?: (code: string) => void,
): BotPolicy {
  let pending = reservation;
  return {
    id: inner.id,
    decide(ctx) {
      if (presence && !isVisit(presence, ctx.tSimMs)) return inner.decide(ctx);
      const active = (pending = activeReservation(ctx.state, ctx.engine, pending));
      if (!active) return inner.decide(ctx);
      const first = reservationPurchase(ctx.state, ctx.engine, active);
      if (first.length === 0) return reservePurchases(ctx.state, ctx.engine, inner.decide(ctx), active);
      const copy = structuredClone(ctx.state);
      for (const intent of first) if (applyBotIntent(copy, ctx.engine, intent, ctx.tSimMs, moves) && intent.kind === "buyUpgrade") onPurchased?.(intent.code);
      pending = activeReservation(copy, ctx.engine, active);
      return [...first, ...reservePurchases(copy, ctx.engine, inner.decide({ ...ctx, state: copy }), pending)];
    },
  };
}
