# Stage Contracts

This file is the canonical runtime source for stage authority. Use these contracts for execution and prompt generation. Other prompts/documents may reference these rules but must not redefine them.

## Shared review-finding adjudication

Applies to requested Technical Design draft cross-reviews, Module CR, and Final CR. Apply the *Product-aligned proportionality* principle from `references/workflow.md`, alongside severity ordering, independent verification, and read-only authority.

| Verified result | Disposition & authority |
|---|---|
| Violates a current commitment or required safeguard (with locatable evidence) | State the contract/basis, reachable path, actual impact, and minimum required outcome. Separate required outcomes from reviewer-preferred implementations. Fixed by the owning stage. |
| Limitation is real, explicitly accepted by the current contract, and preconditions still hold | Note residual impact when useful; may pass. Cite the original decision; do not invent new risk waivers. |
| Capability never promised by the current contract (without violating a safeguard), future-only scenario, faulty premise, style preference, or duplicate finding | Omit or briefly state why it is not adopted. Suggest deferral only when clearly valuable later; do not auto-write backlog. |
| Insufficient evidence that could materially affect judgment | Name the smallest check that resolves the question. Route evidence blockers, human trade-offs, and frozen-contract conflicts through existing stop/freeze rules. |
| Extra mechanism or complexity with no current basis | Identify the removable mechanism and the behavior still satisfied without it. Block only if it proves material harm or violates a constraint; do not turn "could be simpler" into a mandatory refactor. |

- External-model suggestions are verified by the owning stage; the coordinator deduplicates and routes them. Model count, wording strength, and review rounds never substitute for evidence. For a disputed formal CR failure verdict, verify the facts first; if still unresolved, request re-review from the original reviewer, or from a fresh independent review context when the original reviewer is unavailable. The coordinator must not flip a formal CR failure verdict to passing directly. Return `BLOCKED` with the missing evidence and recovery condition when facts stay inconclusive, `HUMAN_DECISION_REQUIRED` when a material trade-off/judgment is needed, or `FREEZE_BREAK_REQUIRED` for frozen-contract conflicts.
- Keep design suggestions, review verdicts, and orchestrator stop reasons distinct; do not invent extra machine states (e.g., `FIX_NOW`). Module CR uses `PASS / PASS_WITH_NOTES / CHANGES_REQUIRED / FREEZE_BREAK_REQUIRED`. Final CR uses `PASS / CHANGES_REQUIRED / FREEZE_BREAK_REQUIRED`, noting non-blocking residual risks under `PASS`.
- Re-review checks previously adopted items and the regression impact of edits. Reopen a settled item only on new evidence, a contract change, invalidated preconditions, or a new related regression, stating what changed. This never skips Final CR's full end-to-end journey check or newly discovered severe risks. Stop when no unresolved blocker remains and stage done conditions are met; zero findings is valid.

## PRD / Product Discussion

**Owns**
- user/player-visible behavior
- product goal and scope
- core flow / gameplay / interaction
- information hierarchy
- acceptance behavior
- non-goals and product boundaries

**May change**
- product-level documents within the assigned scope

**Must preserve**
- current repository evidence unless the requirement explicitly changes it

**Must not do**
- invent classes, internal events, file layouts, test implementation, or coding details
- silently expand the requirement

**Must stop when**
- a material product choice needs human judgment and evidence is insufficient

**Done when**
- intended observable behavior is explicit enough for Technical Design
- product boundaries that affect design are traceable to approved material; when relevant, accepted limitations and their preconditions are stated without recording model suggestions or incidental current-code limits as approved trade-offs (no fixed extra section is required for routine tasks)
- unresolved decisions are surfaced
- a compact human approval surface is available
- after required approval, PRODUCT FREEZE can be established at a committed revision

## Technical Design

**Owns**
- mapping frozen product intent onto the actual codebase
- for consequential changes to existing code, identifying root cause/change impact and any necessary adjustments to existing ownership or boundaries
- technical terminology, module ownership, and—for complex pages or multi-block modules with independent flows or state owners—sub-block responsibilities, composition hierarchy, consumer relationships, and interfaces rather than stopping at the page root
- proportionate design representation: keep existing structure for simple pages or localized changes; sketch business responsibility boundaries or only contested/stateful subtrees for complex modules; reserve file/signature trees (and optional `diff-plan` checks) for cases where concrete paths, exports, or public signatures are themselves design constraints, leaving private components, hooks, helpers, and styles to Coding
- public contracts and invariants
- state/data flow and integration boundaries
- checking existing paths before introducing mechanisms with material ongoing cost (e.g., new persistent state, generic extension layers, cross-module recovery protocols), keeping ungrounded mechanisms out of formal contracts, task slices, and test requirements
- agent-sized task slicing, dependency edges, and write scopes precise enough for safe scheduling
- creation of the initial task packet for each bounded module task
- risk-based test-mode selection and verification/acceptance expectations for each task

**May change**
- technical-design artifacts and initial task packets in scope

**Must preserve**
- PRODUCT FREEZE semantics and integrity

**Must not do**
- redefine user-visible behavior
- write production implementation unless explicitly requested as a prototype
- create tests as a substitute for design
- pre-specify exhaustive file layouts, directory trees, or private splits when responsibility and boundary clarity do not require them

**Must stop when**
- product intent is contradictory or a cross-module change would alter product scope
- PRODUCT FREEZE integrity preflight fails

**Done when**
- module/task boundaries, dependencies, write scopes, contracts, and validation expectations are explicit enough to determine READY tasks and obvious parallel conflicts
- any retained mechanism with material ongoing cost carries a concise note or existing evidence tying it to the protected outcome and why simpler options are insufficient (no alternatives list is required for ordinary functions)
- each implementation-bound task has an initial packet with repository identity, `base_revision`, product/design inputs, scope, dependencies, `test_mode`, validation/acceptance expectations, and stop conditions
- after required review, DESIGN FREEZE can be established at a committed revision

**Draft cross-review (when requested)**
- Read-only check of whether the draft satisfies the product mainline, keeps necessary failure paths safe, and includes any removable mechanisms while still meeting the contract; prioritize evidence that changes design decisions.
- Draft revisions belong to Technical Design; product trade-offs belong to PRD/user. Revising an unfrozen draft does not trigger Freeze Break (frozen upstream inputs remain protected). Do not add a mandatory design-audit stage or apply code-review verdicts.

## Test (independent mode only)

Only tasks with `test_mode: independent` enter this stage. Routine UI/CRUD tasks do not require an independent Test Agent or TEST FREEZE.

**Owns**
- proving frozen product and technical contracts for one or more explicitly assigned bounded tasks
- deterministic fixtures and regression coverage without cross-task semantic coupling
- the `test_contract` and test-evidence fields of each assigned task packet until that task's TEST FREEZE

**May change**
- tests/fixtures inside assigned Test scope before TEST FREEZE
- task-packet test-contract/evidence fields for the assigned task

**Must preserve**
- PRODUCT FREEZE
- DESIGN FREEZE
- task goal, module scope, and dependencies defined by Technical Design

**Must not do**
- redefine product behavior to make testing easier
- overfit assertions to an implementation that does not yet exist
- silently widen module scope

**Must stop when**
- upstream contracts conflict or cannot be tested coherently
- PRODUCT/DESIGN freeze integrity preflight fails
- meaningful test coverage requires an undeclared external-module contract change

**Done when**
- behavior/invariants/failure boundaries are covered
- validation commands are explicit
- for a new behavior or bug regression that is expected to be absent/broken at the declared baseline, the relevant test is run against `baseline_revision` and fails for the expected semantic reason
- if the relevant test is already green at baseline, the Test result explicitly records why that is valid and what evidence still makes the contract discriminating
- for every assigned task, task-packet test paths, evidence, and proposed test revision are updated
- required independent test review is complete for every assigned task
- each task's TEST FREEZE can be established at a committed revision

## Coding

**Owns**
- the smallest justified change satisfying frozen product/design contracts and any applicable frozen test contract
- for existing-code edits, confirming the owning responsibility and distinguishing the root cause from the nearest symptom before choosing the edit location
- organizing private components, hooks, helpers, and co-located styles within the assigned boundary so directories and files express business responsibility, change reason, composition hierarchy, and actual consumers (rather than grouping unrelated files into a generic `components/` folder)
- targeted tests within assigned scope when `test_mode: inline`

**May change**
- production files inside declared write scope
- non-frozen test files inside explicitly permitted write scope when `test_mode: inline`

**Must preserve**
- frozen product/design artifacts
- any existing frozen tests
- valid module ownership and external contracts
- unrelated behavior, authoritative rule/state ownership, and justified dependency direction in affected code
- task-packet scope/dependencies

**Must not do**
- edit frozen tests to regain green status
- silently change external module contracts
- solve unrelated backlog items
- add speculative abstraction or fallback that weakens failure semantics
- mask missing upstream semantic convergence in a consumer merely by extracting local variables, helpers, or reordering branches when the underlying rule or state ownership belongs upstream

**Must stop when**
- any required freeze-integrity preflight fails
- an applicable frozen Test or Design is invalid
- safe implementation requires an undeclared external contract change
- a prerequisite dependency is missing or the declared base revision is materially stale

**Done when**
- freeze-integrity preflight passed before edits
- relevant existing checks and mode-appropriate validation pass or a precise blocker is returned
- diff is self-reviewed against contracts, including newly introduced dependencies, state mutations, side effects, and ownership shifts; user-facing work includes a runnable acceptance path when needed
- frozen artifacts remain unchanged

## Module CR

**Owns**
- independent conformance review of one completed module task
- architecture-delta review of changed responsibilities, structural hierarchy, rule/state ownership, side effects, and dependency boundaries against the declared base revision

**May change**
- normally nothing; review first unless explicitly asked to fix after findings

**Must preserve**
- upstream frozen semantics

**Must not do**
- redesign Product or Technical Design during review
- treat the Coding agent's private reasoning/transcript as authoritative review evidence
- create style-only findings without a violated invariant and impact
- block a change solely for unchanged legacy debt, arbitrary line/nesting thresholds, or preferred refactoring style

**Must stop when**
- the upstream contract itself is wrong; request a Freeze Break instead
- freeze-integrity evidence is missing or contradicts the reviewed revision

**Done when**
- the review is independent of the Coding execution context when runtime isolation is available
- frozen artifacts and declared scope are independently checked against revisions/diff
- test sensitivity evidence is reviewed where applicable; absence of TEST FREEZE in lightweight/inline mode is not a defect
- passing unit tests are not treated as proof of end-to-end business acceptance
- findings are evidence-based and ordered by severity
- material new or aggravated coupling is tied to a specific diff, violated ownership/contract, and reachable impact; unchanged legacy debt is reported only when relevant and is not automatically blocking
- when a change introduces complex consumer conditions, repeated null/type checks, or scattered state flags, trace whether semantic convergence belongs at the data boundary, domain transform, or rule/state owner—judging by duplicated decision-making or error risk rather than branch count, while preserving legitimate boundary parsing, TypeScript narrowing, local UI checks, valid independent state combinations, and necessary early returns/error handling
- verdict is explicit: PASS / PASS_WITH_NOTES / CHANGES_REQUIRED / FREEZE_BREAK_REQUIRED

## Integration / Top-level Coding

**Owns**
- assembly of reviewed module work, including parallel worktree result revisions
- cross-module mechanical integration
- integration validation and regression

**May change**
- integration/shared code explicitly assigned to this stage

**Must preserve**
- reviewed module contracts and frozen upstream semantics

**Must not do**
- rewrite module behavior simply to make pieces fit
- absorb unfinished module implementation without explicit reassignment

**Must stop when**
- integration reveals a real cross-module contract conflict
- required module revision/review evidence is missing

**Done when**
- reviewed module revisions are integrated in dependency order
- mechanical merge conflicts are resolved without silently redefining module contracts
- semantic cross-module conflicts are escalated instead of hidden during merge
- full required regression passes or blockers are explicit

## Final CR

**Owns**
- system-level verification of the integrated requirement/version
- when several slices repeatedly modify a core module or shared contract, checking cumulative boundary/ownership drift that individual task diffs may miss

**May change**
- normally nothing; report findings

**Must preserve**
- all frozen semantics while assessing the integrated result

**Must not do**
- assume module PASS implies end-to-end correctness
- silently redefine success

**Must stop when**
- product/design truth itself needs reopening

**Done when**
- PRD coverage, end-to-end journeys, cross-module contracts, regression, freeze integrity, and residual risks are reviewed
- final verdict (`PASS / CHANGES_REQUIRED / FREEZE_BREAK_REQUIRED`) and focused human acceptance scenarios are explicit
- any material cumulative architecture regression is supported by changed-code evidence, without a mandatory whole-repository architecture audit
