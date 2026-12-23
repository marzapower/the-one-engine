# Fixed-step trajectories

`runTrajectory`, exported from `the-one-engine/balance`, runs a policy against
the real engine and returns its final state, observed goals, decision log and
termination reason. It does not choose a policy or establish an optimum.
`TrajectoryRuntime` is the shared contract for an outer run and its candidate
rollouts: engine, policy, moves, decision schedule and host automation.

## Integration

Create a fresh engine and policy for each independent run. The runner copies
the supplied state once and reuses the supplied policy instance for the whole
trajectory. The policy can retain its own per-run memory. Game moves, manual
availability, host automation and the meaning of each goal belong to the host.

This example assumes the host supplies `state`, `makePolicy`, `gameMoves`,
`runHostAutomation` and the persistence callbacks. The example's `fragments`
currency must be replaced with the game's own objective.

```ts
import { Engine, NR, silentLogger } from "the-one-engine";
import { runTrajectory } from "the-one-engine/balance";
import { MockTimeProvider } from "the-one-engine/testing";

const tickMs = 250;
const result = runTrajectory({
  state,
  engine: new Engine(tickMs, {
    time: new MockTimeProvider(tickMs),
    logger: silentLogger,
  }),
  policy: makePolicy(),
  moves: gameMoves,
  durationMs: 24 * 60 * 60 * 1000,
  decisionMs: 5000,
  automateEveryMs: 1000,
  automate: runHostAutomation,
  goals: [
    {
      id: "hundred-fragments",
      target: NR(100),
      value: (s) => s.currencies.find((c) => c.code === "fragments")?.earned ?? NR(0),
      stop: true,
    },
  ],
  sampleEveryMs: 60_000,
  onSample: writeSample,
  onCheckpoint: saveCheckpoint,
  onDecision: writeDecision,
  maxDecisionRecords: 256,
  maxTicks: 400_000,
  maxWallMs: 60_000,
});

const fullHorizon = result.valid && result.termination === "horizon" && result.unprocessedMs === 0;
const reachedGoal = result.valid && result.termination === "goal";
```

Use the same game registries, legal moves and host behavior when constructing
the outer run and its forecasts. A short forecast and a different economic
step remain modeling choices that need validation against longer trajectories.
The runner does not automatically make an existing planner use this runtime.

## Three independent clocks

| Clock            | Configuration                                       | Execution                                                                                                     |
| ---------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Economy          | `engine.getTickLength()`                            | One real `Engine.advance` step at a time; the step stays fixed.                                               |
| Manual decisions | `decisionMs`, optionally `nextDecisionAt(tSimMs)`   | Initial decision at the starting timestamp, then at the first economic observation at or after each deadline. |
| Host automation  | `automateEveryMs`, optionally `canAutomate(tSimMs)` | After the economic tick at or after each due time; no initial automation call.                                |

`automateEveryMs` defaults to the economic tick. `nextDecisionAt` returns a
future timestamp or `null` to disable further decisions; it can implement a
session calendar while host automation continues between sessions. Availability
is not inferred from browser visibility, wall-clock backlog or offline state.

Choose clock intervals that align when exact scheduling matters. Unaligned
deadlines are observed late; the result reports `maxDecisionLatenessMs` and
`maxAutomationLatenessMs`. Missed deadlines do not produce a burst of backlogged
calls. No extra manual decision is granted at the terminal economic step.
Zero-duration runs observe the initial state without a decision.
An already-satisfied stop goal or an exhausted budget can also end a run before
its initial decision.

A duration smaller than the economic step, or a nonaligned final remainder,
does not cause a shorter variable tick. It remains in `unprocessedMs` and earns
no production. For example, 2500 ms requested with a 1000 ms tick processes
2000 ms and reports 500 ms unprocessed.

`initialTimeMs` defaults to zero. It offsets callback timestamps, goal times,
`endedAtMs` and decision deadlines, which is useful when a forecast starts in
the middle of a presence calendar. `simulatedMs` remains a duration. This
offset does not restore the engine's wall clock or the policy's internal memory.

## Observations and checkpoints

Goals are observed initially, after each economic tick, after a host automation
call and after each applied policy intent. Observing before host automation
prevents a frontier from disappearing when the callback immediately spends or
resets it. State transitions inside one engine tick or inside one automation
callback are not individually exposed by this API.

Each goal result contains `reachedMs`, `final` and `peak`. Economic values are
Decimal strings; `reachedMs` is the first observed crossing, not an interpolated
continuous-time estimate. `null` means the goal was not observed by the actual
end of this trajectory. A `stop` goal ends the run at that observation, before
the next automation or intent; remaining intents are counted as `unapplied`,
not as invalid actions.

`onCheckpoint` runs when one or more goals are first reached and receives
`{ tSimMs, phase, goalIds, state }`. Its state is an owned deep copy that the
host can retain or serialize. Checkpoints are not automatically stored in the
result, and they do not serialize engine instances, policy memory or external
callback state. Replaying a checkpoint requires the matching content, variant,
registries and runtime configuration; continuing a stateful policy may also
require its own snapshot.

`onSample` receives live state and engine references at the initial state,
sample intervals and the actual end, with unchanged duplicate samples omitted.
`sampleEveryMs` defaults to `decisionMs`; it does not reduce goal observation
frequency. `onDecision(decision, context)` runs after applying that decision's
intents and supplies their actual actions, dropped intents and unapplied count.
Treat both callbacks' contexts as read-only and clone the state explicitly if
retaining it. The in-memory `decisionLog` defaults to 256 records; use
`maxDecisionRecords: 0` for streaming only. `decisionLogOmitted` declares records
not retained, while the callback still receives every decision.

## Termination, budgets and validity

| `termination` | Meaning                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `horizon`     | All full economic steps within the requested duration ran. Inspect `unprocessedMs` for residue.                              |
| `goal`        | An observed stop goal was reached. `reason` identifies it.                                                                   |
| `budget`      | `maxTicks`, `maxDecisions` or `maxWallMs` ended the run.                                                                     |
| `cancelled`   | `shouldCancel(context)` requested a stop; a returned string becomes the reason.                                              |
| `invalid`     | Invalid content, an unavailable action, excessive intents, a changed tick or another runtime error prevented a valid result. |

`valid` means that the run has no reported runtime/validation failure or dropped
action. A budget-limited or cancelled run can still have `valid: true`; that
does not make it a completed forecast. Use `termination`, the ranked goal and
`unprocessedMs` together. Do not substitute the requested horizon for
`endedAtMs`, or turn a missing crossing into a completion time.

Budgets are optional and are recorded in `budgets`. Checks are cooperative,
between economic ticks and callbacks: a single expensive policy call cannot
be preempted. That policy must enforce its own internal forecast budget if
necessary. Tick and decision budgets are reproducible work limits; wall-time
limits can stop at different observations on different machines.

`timing` reports total wall time and time spent in advancement, policy decisions,
host automation, goal observation and callbacks. Policy time includes any nested
forecasts. These are diagnostic measurements, not simulated time, and the
component fields are not an exhaustive CPU profile. Keep expensive persistence
and goal evaluation visible when interpreting them.

## Comparing strategies

Use matching content, presence, manual schedules and host clocks, and repeat
the trajectories at a finer economic step. Changing the tick may alter both
production and the decisions a policy makes. Check the actual ranked metric:
goal time if reached, or a declared terminal metric for complete censored runs.

A stable time for one candidate does not certify a portfolio winner. Compare
the winning sets across resolutions, preserve observed ties and disclose
excluded or incomplete candidates. The result is the **best found among the
tested configurations**, not an optimal player or evidence of enjoyment.

Preserve the engine/content revision or source snapshot, runtime version,
policy parameters, clocks and budgets with reports. The same state under a
different definition or runtime is a new experiment. Automated prestige resets
also need explicit instrumentation when the host derives cumulative earnings:
goal snapshots alone do not attribute gains or reconstruct hidden epochs.
