import type { Engine } from "../../core/engine";
import type { Prestige } from "../../models/base";
import { N } from "../../nums";
import type { GameState } from "../../state";
import { isOpen, isVisit } from "../calibration/presence";
import { type ProducerMode, automationIntents, cheapestShopIntents, shopOrderIntents } from "../calibration/run-policy";
import { applyBotIntent } from "../harness";
import type { BotContext, BotIntent } from "../types";
import { candidateIntents, candidateKey, enumerateCandidates } from "./candidates";
import { compareOutcomes, prestigeLayers, progressCodes, progressValue, runElapsedMs } from "./goals";
import { type UpgradeReservation, activeReservation, reservationPurchase, reservePurchases } from "./reservation";
import { type RolloutRoutine, rollout } from "./rollout";
import type { DecisionRecord, PlanCandidate, PlannerInput, PlannerPolicy, PlannerStats, RolloutOutcome } from "./types";

const HOUR_MS = 3_600_000;

export const PLANNER_DEFAULTS = {
  horizonFactor: 2,
  minHorizonMs: 2 * HOUR_MS,
  maxHorizonMs: 72 * HOUR_MS,
  rolloutTickMs: 60_000,
  closedTickMs: 300_000,
  gesturesPerVisit: 4,
  depth: 1 as 1 | 2,
  replanEveryVisits: 1,
  initialMode: "all" as ProducerMode,
  significance: { raceMs: 120_000, primaryDecades: 0.1 },
};

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) throw new Error(`createPlannerPolicy: ${name} must be a whole number >= 1 (got ${String(value)})`);
}

/**
 * The planner (design: docs/superpowers/specs/2026-11-03-pianificatore-design.md).
 * Outside the visits it does what the routine does (the automations of an
 * open page). At a visit it buys the shop order, then, on a copy of the
 * state, compares the candidates by playing each one forward to a horizon
 * and reading the progress there (prestige currency earned, top layer
 * first, what a prestige would pay included): a prestige of a higher layer
 * that beats its own baseline on its own horizon wins at once; otherwise the
 * modes, the moves, the upgrades and the prestige of the lowest layer
 * compete on the horizon of the current run. A tie goes to the baseline,
 * unless the candidate is what the routine would do at the next visit anyway
 * (a ready move, the cheapest shop upgrade): then it is done now, so the real
 * run matches the rollouts. An immediate action is followed by another
 * round, up to `gesturesPerVisit`; a change of mode ends the visit. The
 * chosen intents go to the harness, which applies them to the real state.
 */
export function createPlannerPolicy(input: PlannerInput): PlannerPolicy {
  const o = { ...PLANNER_DEFAULTS, ledger: true, ...input.options, significance: { ...PLANNER_DEFAULTS.significance, ...input.options.significance } };
  if (!(o.significance.raceMs >= 0) || !(o.significance.primaryDecades >= 0))
    throw new Error("createPlannerPolicy: significance.raceMs and significance.primaryDecades must be >= 0");
  if (!(o.horizonFactor > 0)) throw new Error(`createPlannerPolicy: horizonFactor must be positive (got ${String(o.horizonFactor)})`);
  if (!(o.minHorizonMs > 0) || !(o.maxHorizonMs >= o.minHorizonMs)) throw new Error("createPlannerPolicy: minHorizonMs must be positive and maxHorizonMs at least minHorizonMs");
  if (!(o.rolloutTickMs > 0) || !(o.closedTickMs > 0)) throw new Error("createPlannerPolicy: rolloutTickMs and closedTickMs must be positive");
  assertPositiveInteger(o.gesturesPerVisit, "gesturesPerVisit");
  assertPositiveInteger(o.replanEveryVisits, "replanEveryVisits");
  if (o.depth !== 1 && o.depth !== 2) throw new Error(`createPlannerPolicy: depth must be 1 or 2 (got ${String(o.depth)})`);
  if (o.initialReservation) assertPositiveInteger(o.initialReservation.level, "initialReservation.level");

  const moves = input.moves;
  const shopCodes = new Set((o.shopOrder ?? []).map((item) => item.code));
  /** Shop upgrades chosen at least once: the continuation buys these, cheapest first (nothing, until the first choice). */
  const approved = new Set<string>(o.initialApproved);
  const routine: RolloutRoutine = {
    producerCurrency: o.producerCurrency,
    movePriority: o.routineMoves ?? o.movePriority,
    presence: o.presence,
    automation: o.automation,
    shopOrder: o.shopOrder,
    shopCodes: approved,
  };
  const candidateOpts = { shopCodes, moveCodes: o.movePriority };
  /** One engine for the rollouts of this planner, another for the planners inside them (depth 2); both lazy. */
  let rolloutEngine: Engine | undefined;
  let innerEngine: Engine | undefined;
  const engineForRollouts = (): Engine => (rolloutEngine ??= input.makeEngine());
  const engineForInner = (): Engine => (innerEngine ??= input.makeEngine());

  let mode: ProducerMode = o.initialMode;
  let reservation: UpgradeReservation | undefined = o.initialReservation;
  const ledger: DecisionRecord[] = [];
  const stats: PlannerStats = { visits: 0, plannedVisits: 0, rollouts: 0, rolloutMs: 0 };
  let lastDecidedMs = -1;
  let lastSignature = "";
  let sinceReplan = 0;

  const horizonOf = (state: GameState, prestige: Prestige | undefined): number =>
    Math.min(o.maxHorizonMs, Math.max(o.minHorizonMs, o.horizonFactor * runElapsedMs(state, prestige)));

  const play = (
    state: GameState,
    tSimMs: number,
    first: BotIntent[],
    playMode: ProducerMode,
    layers: Prestige[],
    topLayer: number,
    horizonMs: number,
    race?: { target: number; spendAfter: boolean },
    playReservation?: UpgradeReservation,
  ): RolloutOutcome => {
    stats.rollouts++;
    const started = performance.now();
    const continuation =
      o.depth > 1
        ? createPlannerPolicy({
            ...input,
            makeEngine: engineForInner,
            options: {
              ...input.options,
              depth: 1,
              ledger: false,
              initialMode: playMode,
              initialReservation: playReservation,
              initialApproved: [...new Set([...approved, ...first.filter((intent) => intent.kind === "buyUpgrade").map((intent) => intent.code)])],
            },
          })
        : undefined;
    const outcome = rollout({
      engine: engineForRollouts(),
      state,
      tSimMs,
      horizonMs,
      first,
      mode: playMode,
      layers,
      topLayer,
      routine,
      moves,
      clickable: input.clickable,
      openTickMs: o.rolloutTickMs,
      closedTickMs: o.closedTickMs,
      continuation,
      reservation: playReservation,
      ...(race && { raceTarget: race.target, spendAfter: race.spendAfter }),
    });
    stats.rolloutMs += performance.now() - started;
    return outcome;
  };

  /** One visit: the shop order, then the planning rounds on a copy; returns the intents to apply for real. */
  const planVisit = (state: GameState, engine: Engine, tSimMs: number): BotIntent[] => {
    const copy = structuredClone(state);
    const intents: BotIntent[] = [];
    const take = (list: BotIntent[]): void => {
      for (const intent of list) if (applyBotIntent(copy, engine, intent, tSimMs, moves)) intents.push(intent);
    };
    const modeIntents = (which: ProducerMode, target: UpgradeReservation | undefined): BotIntent[] =>
      reservePurchases(copy, engine, candidateIntents(engine, copy, { kind: "mode", mode: which }, o.producerCurrency), target);

    reservation = activeReservation(copy, engine, reservation);
    const committed = reservationPurchase(copy, engine, reservation);
    if (committed.length > 0) {
      take(committed);
      approved.add(reservation!.code);
      reservation = activeReservation(copy, engine, reservation);
    }

    take(reservePurchases(copy, engine, shopOrderIntents(copy, engine, o.shopOrder ?? []), reservation));

    let candidates = enumerateCandidates(engine, copy, moves, candidateOpts);
    const signature = `${mode}|${reservation ? `${reservation.code}:${reservation.level}` : ""}|${candidates.map(candidateKey).join(",")}`;
    if (signature === lastSignature && ++sinceReplan < o.replanEveryVisits) {
      take(modeIntents(mode, reservation));
      return intents;
    }
    lastSignature = signature;
    sinceReplan = 0;
    stats.plannedVisits++;

    const layers = prestigeLayers(copy);
    const codes = progressCodes(copy, layers);
    const layerOf = (candidate: PlanCandidate): number => (candidate.kind === "prestige" ? layers.findIndex((p) => p.code === candidate.code) : 0);
    /** What the routine would do at the next visit anyway: a ready move of its list, or the cheapest affordable approved shop upgrade (without an order). Ties go to it. */
    const routineWouldDo = (candidate: PlanCandidate): boolean => {
      if (candidate.kind === "move") return routine.movePriority.includes(candidate.code);
      if (candidate.kind === "upgrade" && !o.shopOrder) {
        const cheapest = cheapestShopIntents(copy, engine, shopCodes, undefined, approved)[0];
        return cheapest?.kind === "buyUpgrade" && cheapest.code === candidate.code && reservePurchases(copy, engine, [cheapest], reservation).length > 0;
      }
      return false;
    };
    /** A clear gain over `best`, in the order of `compareOutcomes`: better layers; else the race won by at least `significance.raceMs` (and not lost); else, the race tied, the primary peak higher by at least `significance.primaryDecades`. */
    const clearlyBetter = (outcome: RolloutOutcome, best: RolloutOutcome): boolean => {
      const layers = compareOutcomes({ ...outcome, raceMs: null, primary: 0 }, { ...best, raceMs: null, primary: 0 });
      if (layers !== 0) return layers < 0;
      if (outcome.raceMs !== best.raceMs) {
        if (outcome.raceMs === null) return false;
        if (best.raceMs === null) return true;
        return best.raceMs - outcome.raceMs >= Math.max(o.significance.raceMs, 1);
      }
      const decades = outcome.primary - best.primary;
      return decades > 0 && decades >= o.significance.primaryDecades;
    };
    const beats = (candidate: PlanCandidate, outcome: RolloutOutcome, best: { candidate: PlanCandidate; outcome: RolloutOutcome }): boolean => {
      if (clearlyBetter(outcome, best.outcome)) return true;
      return compareOutcomes(outcome, best.outcome) <= 0 && routineWouldDo(candidate) && !routineWouldDo(best.candidate);
    };

    let used = 0;
    for (let step = 1; used < o.gesturesPerVisit; step++) {
      reservation = activeReservation(copy, engine, reservation);
      if (step > 1) candidates = enumerateCandidates(engine, copy, moves, candidateOpts);
      const horizonMs = horizonOf(copy, layers[0]);
      const baseline = play(copy, tSimMs, modeIntents(mode, reservation), mode, layers, 0, horizonMs, undefined, reservation);
      const baselineCandidate: PlanCandidate = reservation ? { kind: "save-upgrade", code: reservation.code } : { kind: "mode", mode };
      let best: { candidate: PlanCandidate; outcome: RolloutOutcome } = { candidate: baselineCandidate, outcome: baseline };
      const evaluated: DecisionRecord["evaluated"] = [{ candidate: best.candidate, outcome: baseline }];

      // A prestige of a higher layer competes on its own horizon, the layers below it played by the routine; the first that beats its baseline wins at once.
      let decided = false;
      for (const candidate of candidates) {
        const layer = layerOf(candidate);
        if (layer <= 0) continue;
        const own = horizonOf(copy, layers[layer]);
        const base = play(copy, tSimMs, modeIntents(mode, reservation), mode, layers, layer - 1, own, undefined, reservation);
        const outcome = play(
          copy,
          tSimMs,
          candidateIntents(engine, copy, candidate, o.producerCurrency),
          mode,
          layers,
          layer - 1,
          own,
          { target: base.primary, spendAfter: true },
          reservation,
        );
        evaluated.push({ candidate, outcome, horizonMs: own });
        if (compareOutcomes(outcome, base) < 0) {
          best = { candidate, outcome };
          decided = true;
          break;
        }
      }
      if (!decided) {
        for (const candidate of candidates) {
          if (candidateKey(candidate) === candidateKey(baselineCandidate)) continue;
          if (layerOf(candidate) > 0) continue;
          const playMode = candidate.kind === "mode" ? candidate.mode : mode;
          const playReservation =
            candidate.kind === "save-upgrade"
              ? { code: candidate.code, level: N(copy.upgrades.find((u) => u.code === candidate.code)!.bought).toNumber() + 1 }
              : candidate.kind === "move" || candidate.kind === "prestige"
                ? reservation
                : undefined;
          const outcome = play(
            copy,
            tSimMs,
            candidateIntents(engine, copy, candidate, o.producerCurrency),
            playMode,
            layers,
            0,
            horizonMs,
            {
              target: baseline.primary,
              spendAfter: candidate.kind !== "mode",
            },
            playReservation,
          );
          evaluated.push({ candidate, outcome });
          if (beats(candidate, outcome, best)) best = { candidate, outcome };
        }
      }

      if (o.ledger) ledger.push({ tSimMs, step, mode, horizonMs, progressCodes: codes, baseline, evaluated, chosen: best.candidate });
      const chosen = best.candidate;
      if (chosen.kind === "save-upgrade") {
        if (reservation?.code !== chosen.code) reservation = { code: chosen.code, level: N(copy.upgrades.find((u) => u.code === chosen.code)!.bought).toNumber() + 1 };
        take(modeIntents(mode, reservation));
        break;
      }
      if (chosen.kind === "upgrade") {
        approved.add(chosen.code);
        reservation = undefined;
      }
      if (chosen.kind === "mode") {
        mode = chosen.mode;
        reservation = undefined;
        take(modeIntents(mode, undefined));
        break;
      }
      take(candidateIntents(engine, copy, chosen, o.producerCurrency));
      used++;
    }
    return intents;
  };

  return {
    id: "planner",
    get ledger() {
      return ledger;
    },
    get mode() {
      return mode;
    },
    get reservation() {
      return reservation;
    },
    get stats() {
      return stats;
    },
    get approved() {
      return approved;
    },
    decide({ state, engine, tSimMs }: BotContext): BotIntent[] {
      const presence = o.presence;
      if (presence && !isVisit(presence, tSimMs)) {
        if (!isOpen(presence, tSimMs)) return [];
        return automationIntents(state, engine, o.automation, routine.movePriority, moves, o.producerCurrency);
      }
      // The harness asks again right after the moves: the visit was planned as a whole.
      if (tSimMs === lastDecidedMs) return [];
      lastDecidedMs = tSimMs;
      stats.visits++;
      return planVisit(state, engine, tSimMs);
    },
  };
}

const hours = (ms: number): string => `${(Math.round((ms / HOUR_MS) * 100) / 100).toString().replace(".", ",")} h`;
const round = (value: number): string => (Math.round(value * 100) / 100).toString().replace(".", ",");
/** A layer entry as the currency it stands for (whole units below 1e9, else a power of ten). */
const layerText = (value: number): string => (value < 9 ? round(progressValue(value)) : `~10^${round(value)}`);

/** One Italian line per decision: the horizon, the choice with its outcome, the baseline, the other candidates. `time` formats an instant or a duration (default: calendar hours). */
export function describeDecision(record: DecisionRecord, time: (ms: number) => string = hours): string {
  const codes = record.progressCodes;
  const outcome = (o: RolloutOutcome): string => {
    const parts = o.layers.map((value, i) => `${codes[i] ?? "?"} ${layerText(value)}`);
    const primaryCode = codes[o.layers.length];
    if (primaryCode !== undefined) parts.push(`${primaryCode} 10^${round(o.primary)}${o.raceMs === null ? "" : ` (gara ${time(o.raceMs)})`}`);
    return parts.join(" · ");
  };
  const chosen = record.evaluated.find((e) => e.candidate === record.chosen) ?? record.evaluated[0]!;
  const others = record.evaluated
    .filter((e) => e !== chosen && e.candidate !== record.evaluated[0]!.candidate)
    .map((e) => `${candidateKey(e.candidate)} [${outcome(e.outcome)}]${e.horizonMs ? ` a ${time(e.horizonMs)}` : ""}`)
    .join("; ");
  return `${time(record.tSimMs)}: orizzonte ${time(record.horizonMs)}, modo ${record.mode}; scelto ${candidateKey(record.chosen)} [${outcome(chosen.outcome)}], base ${candidateKey(record.evaluated[0]!.candidate)} [${outcome(record.baseline)}]${others ? `; altri: ${others}` : ""}`;
}

/** How many times each candidate key was chosen. */
export function ledgerSummary(records: DecisionRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    const key = candidateKey(record.chosen);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}
