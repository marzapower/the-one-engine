# Achievements

The optional `achievements` array belongs to a game definition or a
`GameState`. Give each goal a stable, unique code. Keep titles, icons, hidden
hints and translations in the host, keyed by that code.

```ts
import { Engine, createInitialState, type Achievement } from "the-one-engine";

const state = createInitialState();
const catalog: Achievement[] = [
  { code: "two-goals", condition: { kind: "count", target: 2 } },
  ...[8, 32].map((target): Achievement => ({
    code: "actions-" + target,
    condition: { kind: "metric", code: "actions", target },
  })),
];
state.achievements = catalog;
const engine = new Engine(500, {
  onAchievement: (_, goal) => console.log(goal.code),
});

engine.evaluateAchievements(state, { actions: 8 }); // actions-8
const rows = engine.achievementProgress(state, { actions: 12 });
engine.evaluateAchievements(state, { actions: 32 }); // actions-32, two-goals
engine.evaluateAchievements(state, { actions: 32 }); // no new awards
```

## Conditions and progress

| Kind | Inputs | Meaning |
| --- | --- | --- |
| `currency` | `code`, `field`, `target` | Compare `amount` or `earned`. The latter falls back to amount for currencies without an earned counter. |
| `producer`, `upgrade` | `code`, `field`, `target` | Compare `amount` or paid units in `bought`. |
| `metric` | `code`, `target` | Compare a counter from the host snapshot. Missing inputs never match. |
| `prestige` | `code`, optional `withinMs` | Match a successful conversion before its run clock and stock reset. The time limit is inclusive and applies to the finishing run. |
| `achievement` | `code` | Require an earned code. |
| `count` | `target` | Require that many unlocked catalog entries. Retired codes do not contribute. |
| `all`, `any` | nonempty `conditions` array | Match every child or at least one child at the same checkpoint. |

Numeric comparisons default to `op: "gte"` and also accept `"eq"` and
`"lte"`. Use a numeric string or `NR()` for large thresholds. For example,
to reward a quick run without a particular upgrade, combine predicates.

```ts
const speedrun: Achievement = {
  code: "sprint",
  secret: true,
  condition: {
    kind: "all",
    conditions: [
      { kind: "prestige", code: "reset", withinMs: 60_000 },
      { kind: "upgrade", code: "boost", field: "bought", op: "eq", target: 0 },
    ],
  },
};
```

Progress reads are pure. Use `unlocked` for completion. The live `current`
and `target` are raw numbers for `N()`. Current can drop after a reset,
or be absent for a missing counter. Groups report the number of matching
children. The host decides how to present `secret` goals.

## Checkpoints and rewards

The engine checks growth before automation, completed ticks, both sides of
successful purchases and both sides of successful prestiges. These checks also
run in `advance` and `simulateOffline`. A coarse step observes only its own
checkpoints. Use a smaller step for narrow time windows.

For a custom clock or direct state mutation, call `engine.evaluateAchievements`
after the action. Supply a snapshot as the second argument, or provide
`achievementMetrics(state)` in engine dependencies for automatic checks.
Metrics are read for that check only. Use counters from the state passed to
the callback so simulated and live games stay independent.

Each check returns the newly earned definitions. Dependencies settle in the
same check. The engine updates the ledger before sending `onAchievement` once
per code. Treat this hook as a notification and keep simulation side effects
local to the supplied state.

A producer or upgrade can declare `requiresAchievement` with a code. The
ordinary `unlock` gate still applies. An achievement can also contain
`effects` with the usual growth functions driven by one unit. Supported
targets are producer `produces.*.persec` (or a numbered output), `resetsTo`,
and currency `gainMult`, `dripMult`, `capacityMult` and `coolingMult`.
These modifiers are folded at read time in catalog order after currency
effects for ties. They never accumulate on the saved base. A timed prestige
award does not change the gain already quoted for that conversion.

## Saves

Persist `state.unlockedAchievements` along with the game's counters.
Save `prestigeRuns` when time limits must span reloads. Restore the current
catalog and call the exported standalone `evaluateAchievements(state, metrics)`
once to reconcile an old save without notifications. Only conditions provable
from the snapshot can be reconstructed. For past events, keep a durable count
or best time in the host. A new game starts with an empty ledger. A prestige
keeps it intact.
