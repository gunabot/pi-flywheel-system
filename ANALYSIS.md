# Flywheel Workflow Analysis (`pi-flywheel-system`)

This analysis compares the current implementation (`extensions/flywheel-wizard/index.ts` + `prompts/flywheel/*.md`) against the intended Flywheel methodology.

## Intended Flywheel Methodology

1. Phase 1: Draft the Plan (`plan-drafting-prompt`)
2. Phase 2: Refine the Plan (single-model critique, multi-model merge, integration)
3. Phase 3: Convert Plan to Beads (`plan-to-beads-conversion`)
4. Phase 4: QA the Beads (`beads-qa-prompt`)
5. Phase 5: Implement with Agent Swarm (`marching-orders`)
6. Phase 6: Fresh-Eyes Review (`self-review`, `cross-agent-review`, `commit`)

Key principles:

- ~85% planning / ~10% implementation / ~5% review
- Diff-based revisions
- Beads as an execution graph

## Coverage by Phase

## Phase 1: Draft Plan

Status: Covered

- Wizard supports a structured interview (16 sections) and generates `PLAN.md`.
- Prompt coverage exists via `prompts/flywheel/plan-drafting-prompt.md`.

Evidence:

- `extensions/flywheel-wizard/index.ts`
- `prompts/flywheel/plan-drafting-prompt.md`

## Phase 2: Refine Plan

Status: Covered

- Wizard runs multi-model critique loops, optional merge, and integration.
- Prompts exist for all three sub-steps:
  - `single-model-critique-prompt.md`
  - `multi-model-merge-prompt.md`
  - `integration-prompt.md`
- Wizard convergence heuristic: two consecutive rounds with fewer than 10 changed lines.

Evidence:

- `extensions/flywheel-wizard/index.ts`
- `prompts/flywheel/single-model-critique-prompt.md`
- `prompts/flywheel/multi-model-merge-prompt.md`
- `prompts/flywheel/integration-prompt.md`

## Phase 3: Plan -> Beads

Status: Covered

- Wizard invokes conversion prompt and marks beads generation state.
- Prompt explicitly targets conversion from `PLAN.md` into beadized work.

Evidence:

- `extensions/flywheel-wizard/index.ts`
- `prompts/flywheel/plan-to-beads-conversion-prompt.md`

## Phase 4: Beads QA

Status: Covered

- Wizard executes beads QA prompt and checks stabilization via repeated `br`/`bv` signal signatures.
- Prompt exists and aligns with bead QA intent.

Evidence:

- `extensions/flywheel-wizard/index.ts`
- `prompts/flywheel/beads-qa-prompt.md`

## Phase 5: Agent Swarm Implementation

Status: Covered

- Wizard launches swarm bursts using configured models and marching orders.
- Includes automatic re-anchor before swarm attempts.

Evidence:

- `extensions/flywheel-wizard/index.ts`
- `prompts/flywheel/marching-orders.md`
- `prompts/flywheel/re-anchor-prompt.md`

## Phase 6: Fresh-Eyes Review

Status: Mostly covered

- Wizard runs self-review and cross-agent review phases.
- Commit is implemented as a separate wizard action (`Ctrl+K`) rather than part of phase run semantics.

Evidence:

- `extensions/flywheel-wizard/index.ts`
- `prompts/flywheel/self-review-prompt.md`
- `prompts/flywheel/cross-agent-review-prompt.md`
- `prompts/flywheel/commit-prompt.md`

## Does the code cover all phases?

Yes, all six major phases have explicit implementation and prompt support.  
The “commit” part of Phase 6 is present but modeled as an auxiliary action instead of a strict terminal step in the phase pipeline.

## What is missing or weak vs intended Flywheel principles?

## 1) 85/10/5 enforcement is missing

- No runtime metric, timer, or checkpoint enforces planning-heavy allocation.
- The system does not gate Phase 5 based on planning completeness.

Impact:

- Teams can move to implementation too early, reducing Flywheel discipline.

## 2) Diff-based revision is partially implemented

- Critique/merge prompts ask for diffs.
- Integration applies full review output to plan, but code does not require patch-only updates or validate patch application.
- Convergence uses changed-line thresholds rather than explicit diff validity/quality checks.

Impact:

- Potential drift from “surgical diff-first” plan refinement.

## 3) Beads as execution graph is implicit, not validated

- Prompts discuss dependency structure.
- Wizard does not run graph integrity checks (cycle detection, orphan beads, invalid dependency edges, blocked-ready consistency).

Impact:

- Bead sets may look complete but still be structurally unsafe for swarm execution.

## 4) Weak hard-gating for prerequisites

- Subagents are told to read `AGENTS.md`/`README.md`, but strict preflight validation at wizard entry is limited.
- Operational dependency checks exist for beads tools, but a unified mandatory preflight is not central.

Impact:

- Inconsistent startup behavior and avoidable late-phase failures.

## 5) Convergence criteria are heuristic-only

- Phase 2/4/6 convergence logic is based on line-count or signature stability.
- No hard quality gates (e.g., unresolved critique items, explicit review checklist pass).

Impact:

- “Stable” may not equal “good enough.”

## Does `flywheel-wizard` help orchestrate the workflow?

Yes, strongly.

What it does well:

- Gives one command (`flywheel`) to coordinate the full lifecycle.
- Carries session state and phase progression.
- Provides ergonomic controls for drafting, model configuration, re-anchoring, and commit.
- Uses prompt-specific phase runners rather than ad hoc manual steps.

Where orchestration could improve:

- Add explicit preflight checks before phase execution.
- Add enforceable gate conditions for phase transitions.
- Surface richer progress/quality telemetry (not only stability heuristics).

## Recommendations

## High priority

1. Add explicit 85/10/5 gates.
   - Track effort by phase and warn/block progression if planning share is too low.
2. Make diff-based integration strict.
   - Require patch output from critique/merge/integration and apply patches programmatically.
3. Validate bead graph formally.
   - Add checks for cycles, unresolved dependencies, orphan tasks, and invalid states.

## Medium priority

1. Convert commit into a first-class part of Phase 6 completion criteria (or make policy explicit if optional).
2. Define hard completion checklists per phase, not only stabilization heuristics.
3. Add a single preflight step that validates:
   - required docs (`AGENTS.md`, `README.md`)
   - required tools (`br`, `bv`)
   - expected writable files (`PLAN.md`, beads workspace)

## Low priority

1. Add phase-level telemetry/report output (e.g., JSON artifact) for CI visibility.
2. Add dry-run/simulation mode for refinement and QA loops.

## Bottom Line

The implementation is functionally complete across all six Flywheel phases and already provides strong orchestration via `flywheel-wizard`.  
The biggest gap is methodological rigor: planning ratio enforcement, strict diff mechanics, and formal bead-graph validation are not yet first-class enforcement points.

