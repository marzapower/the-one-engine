import type { Engine } from "../../core/engine";
import type { Prestige } from "../../models/base";
import { N } from "../../nums";
import type { GameState } from "../../state";
import { primaryCurrencyOf } from "../queries";
import type { RolloutOutcome } from "./types";

/**
 * The objective of the planner, read from the definition alone: the layers
 * come from the reset relations between the prestiges; a layer counts what it
 * earned, what its prestige would pay now included; the primary currency
 * races to a few decades above where it stood.
 */

/** `lower` is reset (amount or lifetime earned of its currency) by `upper`. */
function resetBy(state: GameState, lower: Prestige, upper: Prestige): boolean {
  const currency = state.currencies.find((c) => c.code === lower.currencyCode);
  if (!currency) return false;
  return (currency.resetsOn ?? []).includes(upper.code) || (currency.resetsEarnedOn ?? []).includes(upper.code);
}

/**
 * The prestiges from the lowest layer to the highest: a prestige that resets
 * another's currency sits above it. Ties (and games without reset relations)
 * keep the definition order.
 */
export function prestigeLayers(state: GameState): Prestige[] {
  const prestiges = state.prestiges;
  const depth = new Map<string, number>();
  const depthOf = (prestige: Prestige, seen: Set<string>): number => {
    const cached = depth.get(prestige.code);
    if (cached !== undefined) return cached;
    if (seen.has(prestige.code)) return 0; // cycle guard
    seen.add(prestige.code);
    let value = 0;
    for (const other of prestiges) if (other !== prestige && resetBy(state, other, prestige)) value = Math.max(value, depthOf(other, seen) + 1);
    depth.set(prestige.code, value);
    return value;
  };
  for (const prestige of prestiges) depthOf(prestige, new Set());
  return prestiges
    .map((prestige, index) => ({ prestige, index }))
    .sort((a, b) => depth.get(a.prestige.code)! - depth.get(b.prestige.code)! || a.index - b.index)
    .map((entry) => entry.prestige);
}

/** Currency codes of the layers from the top down, then the primary. */
export function progressCodes(state: GameState, layers: Prestige[]): string[] {
  const codes = [...layers].reverse().map((p) => p.currencyCode);
  const primary = primaryCurrencyOf(state);
  if (primary) codes.push(primary.code);
  return codes;
}

/**
 * The layer entries of a state: for every layer from the top down, log10 of
 * (1 + the currency earned + what the prestige would deliver now), so a run
 * that waits is credited for what it holds and the scale never overflows.
 */
export function layersOf(engine: Engine, state: GameState, layers: Prestige[]): number[] {
  const values: number[] = [];
  for (let i = layers.length - 1; i >= 0; i--) {
    const prestige = layers[i]!;
    const earned = N(state.currencies.find((c) => c.code === prestige.currencyCode)?.earned ?? 0);
    values.push(earned.add(engine.prestigeGain(state, prestige).floor()).add(1).log10().toNumber());
  }
  return values;
}

/** log10 of the primary currency's amount, -1 at zero or without a primary. */
export function primaryLog(state: GameState): number {
  const amount = N(primaryCurrencyOf(state)?.amount ?? 0);
  return amount.lte(0) ? -1 : amount.log10().toNumber();
}

/** The value a layer entry stands for: 10^entry − 1 (the earned plus pending currency). */
export function progressValue(entry: number): number {
  return Math.pow(10, entry) - 1;
}

/** Negative when `a` is the better outcome: the layers lexicographically, then the race (earlier wins, never loses), then the primary peak. 0 on a tie. */
export function compareOutcomes(a: RolloutOutcome, b: RolloutOutcome): number {
  const length = Math.max(a.layers.length, b.layers.length);
  for (let i = 0; i < length; i++) {
    const x = a.layers[i] ?? -Infinity;
    const y = b.layers[i] ?? -Infinity;
    if (x !== y) return x > y ? -1 : 1;
  }
  if (a.raceMs !== b.raceMs) {
    if (a.raceMs === null) return 1;
    if (b.raceMs === null) return -1;
    return a.raceMs - b.raceMs;
  }
  if (a.primary !== b.primary) return a.primary > b.primary ? -1 : 1;
  return 0;
}

/** Elapsed ms of the current run of `prestige` (0 before the engine starts its clock). */
export function runElapsedMs(state: GameState, prestige: Prestige | undefined): number {
  return prestige ? (state.prestigeRuns?.[prestige.code]?.elapsedMs ?? 0) : 0;
}
