# pi-flywheel-system

`pi-flywheel-system` is a `pi-coding-agent` extension package that implements a Flywheel Planning workflow through:

- A guided TUI extension command: `flywheel-wizard`
- A set of reusable prompt templates under `prompts/flywheel/`

The package is designed to move work through planning, refinement, execution-graph conversion (beads), QA, swarm implementation, and review.

## Install

```bash
pi install git:github.com/gunabot/pi-flywheel-system
```

## What This Package Provides

## 1) Extension: `flywheel-wizard`

The extension registers a `flywheel` command that opens a wizard with six phases:

1. Draft the plan
2. Refine the plan
3. Convert plan to beads
4. QA the beads
5. Implement with swarm
6. Fresh-eyes review

### Wizard controls

- `Enter` / `Ctrl+R`: run current phase action
- `Ctrl+1`..`Ctrl+6`: jump to phase
- `Ctrl+S`: save interview answers
- `Ctrl+M`: configure critique/review models
- `Ctrl+A`: run re-anchor
- `Ctrl+K`: run commit/push flow
- `Esc`: exit

Phase-1-specific:

- `Tab` / `Shift+Tab`: next/previous interview section
- `Ctrl+Q`: show current interview question
- `Ctrl+E`: show `PLAN.md` (or generated in-memory draft if missing)
- `Ctrl+G`: generate `PLAN.md`

### Prerequisites

- `pi` CLI with extension support
- Peer dependencies available in your pi environment:
  - `@mariozechner/pi-coding-agent`
  - `@mariozechner/pi-tui`
- `br` and `bv` available for beads phases (3-5)
- `AGENTS.md` and `README.md` present in your project (the subagent system prompt expects these)

## 2) Prompt templates (`prompts/flywheel/`)

These templates are the workflow building blocks used by the wizard and can also be run manually.

## Prompt Templates and When to Use Them

### Phase 1: Draft the Plan

- `plan-drafting-prompt.md`
  - Use when: You have initial requirements and want the first complete `PLAN.md`.
  - Input placeholders: project, users, problem, constraints, stack/platform data.
  - Output: structured implementation plan draft.

### Phase 2: Refine the Plan

- `single-model-critique-prompt.md`
  - Use when: You want one model to critique a current plan and propose revisions.
  - Input placeholder: full current plan.
  - Output: critique plus diff.

- `multi-model-merge-prompt.md`
  - Use when: You have multiple critique outputs and need one merged recommendation.
  - Input placeholders: current plan + other model outputs.
  - Output: consolidated critique plus diff.

- `integration-prompt.md`
  - Use when: You want to apply accepted critique into `PLAN.md`.
  - Input placeholders: plan path + review output.
  - Output: integrated updated plan with rationale summary.

### Phase 3: Convert Plan to Beads

- `plan-to-beads-conversion-prompt.md`
  - Use when: `PLAN.md` is stable enough to translate into executable beads.
  - Input placeholder: plan path.
  - Output: bead graph/tasks with dependencies, acceptance criteria, and validation details.

### Phase 4: QA the Beads

- `beads-qa-prompt.md`
  - Use when: You need to validate bead quality/completeness before implementation.
  - Inputs: existing bead state (`br`/`bv` tooling context).
  - Output: corrected bead set and QA adjustments.

### Phase 5: Implement with Agent Swarm

- `marching-orders.md`
  - Use when: You are ready for execution and want subagents to claim/complete beads.
  - Inputs: existing bead backlog and repository context.
  - Output: implementation progress with bead updates.

### Phase 6: Fresh-Eyes Review

- `self-review-prompt.md`
  - Use when: The active implementing agent should inspect and fix its own changes.
  - Output: local issue fixes and hardening.

- `cross-agent-review-prompt.md`
  - Use when: A separate reviewer agent should independently inspect the result.
  - Output: external review fixes and quality improvements.

### Auxiliary prompts (outside core 1-6 loop)

- `re-anchor-prompt.md`
  - Re-orients an agent to project rules/context (especially `AGENTS.md`) before critical tasks.

- `commit-prompt.md`
  - Handles commit/push workflow in clean logical groupings after implementation/review.

## Workflow Mapping

| Flywheel phase | Wizard phase | Primary prompt(s) |
|---|---|---|
| 1. Draft Plan | Phase 1 | `plan-drafting-prompt.md` |
| 2. Refine Plan | Phase 2 | `single-model-critique-prompt.md`, `multi-model-merge-prompt.md`, `integration-prompt.md` |
| 3. Plan -> Beads | Phase 3 | `plan-to-beads-conversion-prompt.md` |
| 4. Beads QA | Phase 4 | `beads-qa-prompt.md` |
| 5. Implement (Swarm) | Phase 5 | `marching-orders.md` |
| 6. Fresh-Eyes Review | Phase 6 | `self-review-prompt.md`, `cross-agent-review-prompt.md` |

## Typical Usage

## Wizard-driven flow

```bash
# after installation, from your target project directory
pi flywheel
```

Recommended sequence in the wizard:

1. Complete Phase 1 interview fields and press `Ctrl+G` to produce `PLAN.md`.
2. Run Phase 2 repeatedly until plan diffs converge.
3. Run Phase 3 to generate beads from `PLAN.md`.
4. Run Phase 4 until bead QA stabilizes.
5. Run Phase 5 to execute beads through the swarm.
6. Run Phase 6 for self-review and cross-agent review.
7. Press `Ctrl+K` to run commit/push automation when ready.

## Manual prompt-driven flow (advanced)

You can run prompts directly if you want custom orchestration:

1. Use `plan-drafting-prompt.md` to create `PLAN.md`.
2. Iterate Phase 2 prompts (`single-model-critique` -> `multi-model-merge` -> `integration`) until stable.
3. Use `plan-to-beads-conversion-prompt.md`.
4. Use `beads-qa-prompt.md`.
5. Use `marching-orders.md` to execute.
6. Use review prompts, then commit with `commit-prompt.md`.

## Package Layout

```text
extensions/flywheel-wizard/index.ts      # wizard extension command and orchestration logic
prompts/flywheel/*.md                    # phase prompts and auxiliary prompts
```

## Notes

- Package name: `flywheel-system`
- Current version: `0.1.0`
- Runtime dependency: `diff`

