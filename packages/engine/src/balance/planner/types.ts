import type { Engine } from "../../core/engine";
import type { PresenceProfile } from "../calibration/presence";
import type { ProducerMode, RunAutomation } from "../calibration/run-policy";
import type { ShopOrder } from "../calibration/types";
import type { ResolvedClickable } from "../definition";
import type { BotPolicy, GameMove } from "../types";
import type { UpgradeReservation } from "./reservation";

/**
 * Planner of the simulated player (design:
 * docs/superpowers/specs/2026-11-03-pianificatore-design.md). Generic: the
 * candidates and the goals come from the state and the definition; the game
 * only injects its moves.
 */

/** What the player can do at a visit: switch the spending mode (and spend now), or one immediate action. */
export type PlanCandidate =
  | { kind: "mode"; mode: ProducerMode }
  | { kind: "move"; code: string }
  | { kind: "upgrade"; code: string }
  | { kind: "save-upgrade"; code: string }
  | { kind: "prestige"; code: string };

/**
 * What a rollout measured, compared in this order:
 * 1. `layers`: per prestige layer from the top down, log10 of (1 + the
 *    currency earned + what the prestige would pay), at its peak over the
 *    rollout — a reset right before the horizon does not hide what the run held;
 * 2. `raceMs`: when the primary currency first reached the peak the baseline
 *    reached (null = never within the horizon; for the baseline itself, when
 *    it reached its own peak): a reset that grows back faster wins the race,
 *    saving never does;
 * 3. `primary`: log10 of the primary currency at its peak.
 */
export interface RolloutOutcome {
  endMs: number;
  layers: number[];
  raceMs: number | null;
  primary: number;
}

export interface DecisionRecord {
  tSimMs: number;
  /** 1-based step within the visit. */
  step: number;
  /** The spending mode before the decision. */
  mode: ProducerMode;
  /** Horizon of the rollouts of this step, ms. */
  horizonMs: number;
  /** Currency codes of the layers, highest first, then the primary. */
  progressCodes: string[];
  /** The current mode played on, with its purchases now. */
  baseline: RolloutOutcome;
  /** Every candidate evaluated, the baseline included, in evaluation order; `horizonMs` when it differs from the step's (a prestige of a higher layer). */
  evaluated: { candidate: PlanCandidate; outcome: RolloutOutcome; horizonMs?: number }[];
  chosen: PlanCandidate;
}

export interface PlannerOptions {
  /** Producers paid in this currency are the ones the spending modes buy. */
  producerCurrency: string;
  /** Codes of the moves the planner offers as candidates when ready, in the order they are evaluated. */
  movePriority: string[];
  /**
   * Codes of the moves the continuation of a rollout performs as soon as they
   * are ready, in priority order (default `movePriority`). The best simple
   * rule the game knows (e.g. its own automation) belongs here: the planner
   * then only departs from it where a rollout shows a gain.
   */
  routineMoves?: string[];
  presence?: PresenceProfile;
  automation?: RunAutomation;
  /** Shop purchases follow this order (as the calibration routine does) and are never planned; without it the continuation buys the cheapest affordable upgrade and the planner decides the rest. */
  shopOrder?: ShopOrder;
  /** The rollouts of a decision last `horizonFactor` times the current run of the layer decided (default 2), between `minHorizonMs` (default 2 h) and `maxHorizonMs` (default 72 h). */
  horizonFactor?: number;
  minHorizonMs?: number;
  maxHorizonMs?: number;
  /** Engine tick of the rollouts with the page open (default 60 000 ms). */
  rolloutTickMs?: number;
  /** Engine tick of the rollouts with the page closed (default 300 000 ms). */
  closedTickMs?: number;
  /** Immediate actions planned per visit, the mode purchase excluded (default 4). */
  gesturesPerVisit?: number;
  /** 1: the routine plays the rollouts on (the reference player); 2: a planner of depth 1 does (the explorer). Default 1. */
  depth?: 1 | 2;
  /** Plan again anyway every N visits when the candidates and the mode did not change (default 1: every visit). */
  replanEveryVisits?: number;
  /** Spending mode at the start (default `all`). */
  initialMode?: ProducerMode;
  /** Optional commitment restored when planning from a checkpoint. Completed or locked targets are released. */
  initialReservation?: UpgradeReservation;
  /** Shop habits restored with a checkpoint or inherited by a deeper planner. */
  initialApproved?: readonly string[];
  /** Keep the decision records (default true). */
  ledger?: boolean;
  /**
   * How much better than the baseline a candidate must be to be chosen, when
   * the layers tie: the race won by at least `raceMs` (default 120 000), or
   * the primary peak higher by at least `primaryDecades` (default 0.1).
   * Below that the baseline (the routine) stays: the planner departs from
   * the routine only on a clear gain.
   */
  significance?: { raceMs?: number; primaryDecades?: number };
}

export interface PlannerInput {
  /** A fresh engine for the rollouts (same tick semantics as the game's). Called at most twice. */
  makeEngine: () => Engine;
  moves: GameMove[];
  clickable?: ResolvedClickable;
  options: PlannerOptions;
}

export interface PlannerStats {
  /** Visits decided (re-asks in the same instant excluded). */
  visits: number;
  /** Visits that ran the rollouts (the others kept the mode). */
  plannedVisits: number;
  rollouts: number;
  /** Wall-clock ms spent in rollouts. */
  rolloutMs: number;
}

export interface PlannerPolicy extends BotPolicy {
  readonly ledger: DecisionRecord[];
  readonly mode: ProducerMode;
  readonly reservation: UpgradeReservation | undefined;
  readonly stats: PlannerStats;
  /** Shop upgrades the planner chose at least once: from then on the continuation of its rollouts buys them cheapest-first, as a habit. */
  readonly approved: ReadonlySet<string>;
}
