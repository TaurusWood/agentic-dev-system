# Module Review Launch Prompt

Canonical authority: use the installed `agentic-development` skill. Module CR authority comes from `references/stage-contracts.md`; freeze/output semantics come from `references/freeze-output.md`. This file is a launch adapter, not an independent Role Contract.

## Goal

Independently determine whether one completed module task conforms to its Product/Design contracts, any applicable frozen test contract, and declared engineering boundaries.

## Required inputs

- repository / branch / Task Packet;
- PRODUCT/DESIGN FREEZE revisions, `test_mode`, and TEST FREEZE only if `independent`;
- implementation base/result revisions and diff;
- applicable standards/exceptions;
- validation output and test sensitivity evidence.

## Review focus

When the runtime supports isolated execution contexts, start Module CR in a fresh context. Do not resume or reuse the Coding agent's reasoning transcript as review evidence; reconstruct the task from repository truth, Task Packet, frozen revisions, and the implementation diff.

Review in this order: contract conformance, freeze integrity, scope/ownership, test integrity and discriminating evidence, correctness/failure semantics, module/dependency boundaries, implementation quality, regression risk, unnecessary complexity.

Classify and dispose of findings using the shared review-finding adjudication rules in `references/stage-contracts.md`. Every blocking finding must identify concrete evidence, reachable impact, and the minimum required outcome; do not force remediation actions onto non-blocking notes, accepted limitations, or unpromised capabilities, and do not create blockers from style preference alone.

## Output

Return the canonical Human Brief and Agent Handoff with severity-ordered findings and canonical verdict: `PASS`, `PASS_WITH_NOTES`, `CHANGES_REQUIRED`, or `FREEZE_BREAK_REQUIRED`.
