# Usage Guide (English)

> Agentic Development System is a software-development protocol executable either manually across chats or by runtimes with sub-agents. The current focus is protocol validation, not scheduler/platform construction.

Chinese version: [`usage.zh-CN.md`](usage.zh-CN.md)

## 1. One runtime protocol

Runtime semantics are defined only by:

- `skills/agentic-development/references/workflow.md`
- `skills/agentic-development/references/stage-contracts.md`
- `skills/agentic-development/references/freeze-output.md`
- `skills/agentic-development/references/prompt-composition.md`

`prompts/*` are launch adapters and no longer duplicate Role Contracts. `docs/*` explains rationale and usage. If explanatory prose conflicts with the Skill references, the Skill references win and the prose should be corrected.

## 2. Install and invoke

- **Team-shared repositories (recommended)**: Use **project-level installation** and commit both `.agents/skills/` and `skills-lock.json` so every machine and teammate runs the same locked revision. Avoid keeping duplicate global symlinks pointing at a local checkout of `agentic-dev-system`, which can mask drift from the committed project version.

```bash
npx skills add TaurusWood/agentic-dev-system -s agentic-development -p --no-gitignore -y
# Sync tracked skills before starting new work (commit separately):
npx skills update -p -y --source TaurusWood/agentic-dev-system
```

- **Personal-only cross-repo usage**: Use `--global` only when a repository does not share Skills with a team:

```bash
npx skills add https://github.com/TaurusWood/agentic-dev-system --skill agentic-development --global --agent codex --yes
npx skills update agentic-development --global
```

Global installation is **machine-local per user**; GitHub alone does not synchronize it. Whether a human opens a fresh chat or a runtime delegates to a sub-agent, the execution unit should use `agentic-development` and read the target repository directly. When isolated sub-agents are available, prefer coordinator-driven automatic continuation; manual chat creation is the fallback.

## 3. Lifecycle

```text
Requirement / finding
→ PRD / Product Discussion
→ PRODUCT FREEZE
→ Technical Design + Task Packet
→ DESIGN FREEZE
→ Choose lightweight / inline / independent verification per task
→ Independent only: Test preparation / TEST FREEZE
→ READY_SET → parallel Coding/worktrees → fresh Module CR per task
→ Integration / next dependency wave
→ Final CR
→ Focused Human Acceptance
```

A task may enter later. Enter at the earliest stage that still owns unresolved truth.

## 4. Freeze is a versioned fact

A freeze requires:

1. the owning stage's required review/approval;
2. the artifact to exist in a committed Git revision;
3. paths + freeze revision recorded in Task Packet/Handoff;
4. stage-specific evidence recorded.

`ready to freeze`, `proposed freeze`, and an uncommitted working tree are not established freezes.

Before writing, downstream stages verify frozen paths against recorded revisions. An unexplained mismatch stops execution rather than allowing the agent to choose the convenient version.

## 5. Risk-based verification and TEST FREEZE

Routine observable UI/navigation and simple CRUD tasks generally use `lightweight` verification: existing checks plus focused manual acceptance, without ceremonial new tests. `inline` adds targeted tests during Coding when they offer real regression value. Complex business rules, computations, algorithms, consequential state transitions, and consequential permissions/financial/data-integrity work use `independent` Test and TEST FREEZE. UI is not an exemption for high-risk logic.

Only for `independent` new behavior or a bug regression expected to be absent/broken at `baseline_revision`, the relevant test should be run at that baseline and fail for the expected semantic reason before TEST FREEZE.

If baseline is already GREEN, record a valid justification instead of manufacturing RED.

This mitigates, but cannot eliminate, false greens: even discriminating tests do not prove the complete business journey.

## 6. Task Packet ownership

Technical Design creates the initial Task Packet with repository/branch/`base_revision`, Product/Design revisions, scope, dependencies, `test_mode`, verification/acceptance expectations, and stop conditions.

Only an independent task has a Test stage and `test_contract` / test-evidence / TEST FREEZE; other tasks use `test_contract: null`. Coding may add scoped non-frozen inline tests. A coordinator may update execution metadata such as phase/status/result revision, but it does not silently rewrite frozen contract fields.

## 7. Runtime-native orchestration and manual fallback

If the runtime provides isolated sub-agents/threads, use one coordinator to continue automatically across routine stages. Compatible independent Test tasks may be batched in one Test context while preserving separate Task Packets, evidence, and TEST FREEZE revisions. Coding and Module CR use separate reasoning contexts; do not resume or reuse the Coding transcript as the independent review context.

Reasoning/context isolation does not imply a separate worktree. Shared workspace is valid for serialized agents when required state is uncommitted.

Before Coding dispatch, the coordinator computes `READY_SET`. If multiple READY tasks are independent, use separate runtime-native worktrees and run them concurrently by default. Serialize only for dependency, write-scope overlap, required shared uncommitted state, global-resource conflict, insufficient isolation, or runtime/resource limits. Each parallel Coding result gets a fresh Module CR context; reviewed revisions are then integrated before the next READY_SET is computed.

A routine stage completion is internal and does not return control to the human.

When delegation is unavailable, use the same protocol manually:

```text
Product Chat
→ Design Chat / test_mode selection
→ [independent only] Test Chat / compatible Test batch
→ Coding Chat
→ fresh Module CR Chat
→ ...
→ Integration Chat
→ Final CR Chat
```

Every execution context reconstructs state from repository truth + Task Packet rather than a long previous-chat summary. Return for focused human acceptance at runnable user-facing module boundaries when automated evidence is insufficient, before the next dependent module/page unless uninterrupted continuation was explicitly authorized. Do not add gates for trivial changes.

## 8. Prompt composition

Prompt Generator remains a composition practice:

```text
current intent
+ canonical stage contract
+ repository truth
+ Task Packet / Freeze Context
→ execution prompt
```

Root prompt files add launch shape only; they do not own Role or Freeze semantics.

> Explore with Discussion; execute with standardized prompts.

## 9. Outputs

In orchestrated mode, intermediate stages return Agent Handoff to the coordinator and continue internally. They do not emit a routine Human Brief.

The coordinator returns a Human Brief only with one canonical stop reason: `COMPLETED`, `HUMAN_DECISION_REQUIRED`, `FREEZE_BREAK_REQUIRED`, `BLOCKED`, `DELEGATION_UNAVAILABLE`, or `FINAL_ACCEPTANCE_REQUIRED`.

Human Discussion is reserved for material product/UX/architecture trade-offs, Freeze Breaks, insufficient evidence, or explicit requests.

Agent Handoff carries execution metadata such as revisions, authority, scope, freeze integrity, validation, blockers, and next stage. Durable project truth remains in the repository.

## 10. Current non-goals

Do not pre-build a DAG engine, scheduler, queue, worktree manager, Agent RPC layer, state database, or large Prompt Compiler merely because future automation may use one.

First validate the protocol on real projects: fresh-context continuity, authority boundaries, freeze integrity, test discrimination, native delegation/continuation, Human Brief cognitive load, and repeated-review/rework reduction.
