import type { Engine } from "../../core/engine";
import { upgradePurchaseBlock } from "../../core/purchase";
import type { GameState } from "../../state";
import { type ProducerMode, producerIntents } from "../calibration/run-policy";
import type { BotIntent, GameMove } from "../types";
import type { PlanCandidate } from "./types";

const MODES: readonly ProducerMode[] = ["all", "top", "top-unlocked", "save"];

/** Stable key of a candidate, for signatures and reports. */
export function candidateKey(candidate: PlanCandidate): string {
  return candidate.kind === "mode" ? `mode:${candidate.mode}` : `${candidate.kind}:${candidate.code}`;
}

/**
 * The candidates of a visit, from the state alone: every prestige that pays
 * at least one unit, every ready move of `moveCodes` (in that order), every
 * upgrade that can be bought now or saved for (those of the shop order
 * excluded: the order buys them), and the spending modes. In this order, which is
 * also the evaluation order.
 */
export function enumerateCandidates(engine: Engine, state: GameState, moves: GameMove[], opts: { shopCodes: ReadonlySet<string>; moveCodes: readonly string[] }): PlanCandidate[] {
  const candidates: PlanCandidate[] = [];
  for (const prestige of state.prestiges) if (engine.prestigeGain(state, prestige).gte(1)) candidates.push({ kind: "prestige", code: prestige.code });
  for (const code of opts.moveCodes) {
    const move = moves.find((m) => m.code === code);
    if (move?.ready(state, engine)) candidates.push({ kind: "move", code });
  }
  for (const upgrade of state.upgrades) {
    if (opts.shopCodes.has(upgrade.code)) continue;
    const block = upgradePurchaseBlock(engine, state, upgrade);
    if (block === null) candidates.push({ kind: "upgrade", code: upgrade.code });
    else if (block === "unaffordable") candidates.push({ kind: "save-upgrade", code: upgrade.code });
  }
  for (const mode of MODES) candidates.push({ kind: "mode", mode });
  return candidates;
}

/** The intents a candidate applies now: a mode buys its producers (none for `save`), the others are one intent. */
export function candidateIntents(engine: Engine, state: GameState, candidate: PlanCandidate, producerCurrency: string): BotIntent[] {
  switch (candidate.kind) {
    case "mode":
      return candidate.mode === "save" ? [] : producerIntents(state, engine, producerCurrency, candidate.mode);
    case "move":
      return [{ kind: "move", code: candidate.code }];
    case "upgrade":
      return [{ kind: "buyUpgrade", code: candidate.code }];
    case "save-upgrade":
      return [];
    case "prestige":
      return [{ kind: "prestige", code: candidate.code }];
  }
}
