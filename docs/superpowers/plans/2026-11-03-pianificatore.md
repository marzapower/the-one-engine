# Pianificatore del giocatore simulato — piano

Evolutiva del 3/11/2026 (design: `../specs/2026-11-03-pianificatore-design.md`).
Lavoro svolto direttamente dall'orchestratore su richiesta dell'owner (nessun
agente, nessun altro modello per i controlli). Nessun commit senza consenso.

## Contratti

### Motore — `balance/harness.ts`

```ts
/** Applica un intento allo stato (unico punto di mutazione, già usato dal loop); undefined se non applicabile. */
export function applyBotIntent(state: GameState, engine: Engine, intent: BotIntent, tSimMs: number, moves?: GameMove[]): SimAction | undefined;
```

### Motore — `balance/calibration/run-policy.ts`

```ts
export type ProducerMode = "all" | "top" | "save";

export interface RunPolicyOptions {
  // … come oggi …
  /** Producer al passo (4): "all" (default, dal più alto in giù), "top" (solo il più alto aperto pagabile), "save" (nessuno finché una mossa o un prestigio non scatta nella run, poi "top"). */
  producerMode?: ProducerMode;
  /** Altri prestigi decisi dalla routine, con regola `rate` o `target` (dopo `prestigeCode`). */
  otherPrestiges?: Record<string, CalibrationPrestigeRule>;
  /** Passo (1) oltre l'ordine: "none" (default) o "cheapest" (il più economico pagabile, ripetuto nel budget), limitato a `fallbackCodes` se dato. */
  shopFallback?: "none" | "cheapest";
  fallbackCodes?: ReadonlySet<string>;
}

export function shopOrderIntents(state, engine, order, budget?): BotIntent[];
export function cheapestShopIntents(state, engine, exclude, budget?, only?): BotIntent[];
export function producerIntents(state, engine, currencyCode, mode?: "all" | "top", allowed?, budget?): BotIntent[];
export function readyMoveIntents(state, engine, priority, moves, allowed?, skip?): BotIntent[];
export function automationIntents(state, engine, automation, movePriority, moves, producerCurrency): BotIntent[];
```

### Motore — `balance/harness.ts` (in più)

```ts
/** Salta a `jumpTo(tSimMs)` in un colpo (simulateOffline a tratti di 24 h, tick `tickLengthAt`), poi decide all'arrivo. */
jumpTo?: (tSimMs: number) => number | undefined;
```

### Motore — `balance/calibration/presence.ts` (in più)

```ts
export function nextOpenAt(profile: PresenceProfile, tMs: number): number;
```

### Motore — `balance/calibration/simulate.ts`

```ts
export interface SimulateOrderInput {
  // … come oggi …
  /** Al posto della routine: il bot che gioca l'ordine (il pianificatore). Riceve le stesse mosse e l'ordine del job. */
  makeBot?: (ctx: { policy: RunPolicyOptions; order: ShopOrder; moves: GameMove[]; makeSim: () => { state: GameState; engine: Engine } }) => BotPolicy;
}
```

### Motore — `balance/planner/` (nuovo)

```ts
// types.ts
export type PlanCandidate =
  | { kind: "mode"; mode: ProducerMode }
  | { kind: "move"; code: string }
  | { kind: "upgrade"; code: string }
  | { kind: "prestige"; code: string };
/** Confronto: layers (log10(1+earned+pendente), picco), poi raceMs (prima è meglio, null perde), poi primary (picco in decadi). */
export interface RolloutOutcome { endMs: number; layers: number[]; raceMs: number | null; primary: number }
export interface DecisionRecord {
  tSimMs: number; step: number; mode: ProducerMode; horizonMs: number; progressCodes: string[];
  baseline: RolloutOutcome;
  evaluated: { candidate: PlanCandidate; outcome: RolloutOutcome; horizonMs?: number }[];
  chosen: PlanCandidate;
}
export interface PlannerOptions {
  producerCurrency: string;
  movePriority: string[];          // candidati
  routineMoves?: string[];         // mosse della continuazione (default movePriority)
  presence?: PresenceProfile;
  automation?: RunAutomation;
  shopOrder?: ShopOrder;
  horizonFactor?: number;          // 2
  minHorizonMs?: number;           // 2 h
  maxHorizonMs?: number;           // 72 h
  rolloutTickMs?: number;          // 60 s
  closedTickMs?: number;           // 300 s
  gesturesPerVisit?: number;       // 4
  depth?: 1 | 2;                   // 1
  replanEveryVisits?: number;      // 1
  initialMode?: ProducerMode;      // "all"
  ledger?: boolean;                // true
  significance?: { raceMs?: number; primaryDecades?: number }; // 120 000, 0.1
}
export interface PlannerInput { makeEngine: () => Engine; moves: GameMove[]; clickable?: ResolvedClickable; options: PlannerOptions }
export interface PlannerPolicy extends BotPolicy {
  readonly ledger: DecisionRecord[];
  readonly mode: ProducerMode;
  readonly stats: { visits: number; plannedVisits: number; rollouts: number; rolloutMs: number };
  readonly approved: ReadonlySet<string>;   // upgrade scelti almeno una volta
}

// goals.ts
export function prestigeLayers(state): Prestige[];                       // dal basso all'alto
export function progressCodes(state, layers): string[];
export function layersOf(engine, state, layers): number[];
export function primaryLog(state): number;
export function progressValue(entry: number): number;                    // 10^entry − 1
export function compareOutcomes(a, b): number;                           // <0 se a è meglio
export function runElapsedMs(state, prestige): number;

// candidates.ts
export function candidateKey(c): string;
export function enumerateCandidates(engine, state, moves, { shopCodes, moveCodes }): PlanCandidate[];
export function candidateIntents(engine, state, c, producerCurrency): BotIntent[];

// rollout.ts
export interface RolloutRoutine { producerCurrency; movePriority; presence?; automation?; shopOrder?; shopCodes? }
export function rollout({ engine, state, tSimMs, horizonMs, first, mode, layers, topLayer, routine, moves, clickable?, openTickMs, closedTickMs, continuation?, spendAfter?, raceTarget? }): RolloutOutcome;

// planner-policy.ts
export const PLANNER_DEFAULTS;
export function createPlannerPolicy(input: PlannerInput): PlannerPolicy;
export function describeDecision(record, time?): string;                 // una riga in italiano
export function ledgerSummary(records): Record<string, number>;
```

### Gioco — `remix/app/balance/calibration/the-one.ts`

```ts
export type TheOneMind = "routine" | "planner" | "explorer";
export const mindFromEnv = (raw?: string): TheOneMind;      // CALIB_MIND, default "routine"
export const plannerKnobsFromEnv = (env?) => ({ maxHorizonMs, minHorizonMs, gesturesPerVisit, replanEveryVisits }); // CALIB_HORIZON_H 72, CALIB_MIN_HORIZON_H 2, CALIB_GESTURES 4, CALIB_REPLAN 1
export function makeTheOneEngine(): Engine;                  // motore nuovo con i growth del gioco
export function theOnePlannerBot(ctx, mind?: TheOneMind, knobs?): PlannerPolicy;
// theOneSimInput(player?, mind?) aggiunge `makeBot` quando la mente non è la routine e offre il Carry "asap";
// la mossa "carry:worth" (regola di Carrying On) è la continuazione dei rollout.
```

Probe versionato `remix/app/balance/calibration/mind.run.ts` (`pnpm mind`):
routine, planner (negozio libero), planner (ordine di riferimento), esploratore
(opzionale), con IF a 35/50 h aperte, prima Hairline, durate delle run, modi e
acquisti scelti, registro delle decisioni e tempi di calcolo.

## Tappe (stato al 3/11/2026 sera)

1. [x] Motore: `applyBotIntent`, `jumpTo`, helper e opzioni della routine,
       `makeBot` in `simulateOrder`; i test esistenti passano invariati.
2. [x] Motore: `planner/` con 21 test su un gioco sintetico (prestigio ora o
       aspetto, compra o risparmia, upgrade non prezzabile, mossa, layer alto,
       presenza, salto dei tratti chiusi, profondità 2, registro, determinismo).
3. [x] Build del motore; gioco: `CALIB_MIND`, `pnpm mind`, test.
4. [x] Misure su The One (umano 2, 5 e 10 giorni): vedi il report della
       sessione; i default sono stati tarati su queste prove.
5. [x] Documentazione: README del motore, TODO.md e CLAUDE.md del workspace.
6. [x] Gate: motore `tsc --noEmit`, `eslint .`, `prettier --check .`,
       `vitest run`; gioco `vitest run` sui file toccati, `tsc` in `remix/`.

## Impatti esclusi

- Nessuna modifica al Builder, al codec dei salvataggi, al gioco in browser.
- Il calibratore senza `CALIB_MIND` produce gli stessi report di prima.
