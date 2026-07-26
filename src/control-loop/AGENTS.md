# Control Loop Guidelines

## Scope
- Applies to `src/control-loop/`.
- Inherits root `AGENTS.md` and `src/AGENTS.md`.

## Design Rules
- Keep orchestration agent-agnostic: depend on the structural `ControlLoopAgent` contract in `src/types/control-loop/types.ts`, never on concrete browser providers or the `HyperAgent` class.
- Sensors are read-only measurements; actuators own all side effects and handle exactly one item per iteration.
- Treat actuator errors as recoverable iteration failures (consecutive-failure cap); treat sensor/controller/gate/feedback errors as fatal loop failures.

## Behavior Requirements
- Re-read human feedback at the start of every iteration so file edits steer the very next cycle.
- Keep every wait bounded: gate/controller holds must respect `maxConsecutiveHolds`, and iteration counts must respect `maxIterations`.
- Keep `ControlLoopResult` and iteration records stable and append-only; downstream consumers audit and replay loops from them.
- Loop mechanics must stay verifiable without a browser or LLM — extend `scripts/test-control-loop.ts` when changing behavior.
