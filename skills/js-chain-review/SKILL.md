---
name: js-chain-review
description: Legacy narrow L2 upstream-responsibility and Tier B escape-hatch review driven strictly by experimental probe suspects and diff-plan deviations from packages/js-quality-harness (not produced by the lightweight js-quality-harness 0.4.0 runner).
license: MIT
metadata:
  version: "0.1.1"
  source: "TaurusWood/agentic-dev-system"
---

# JS/TS L2 Chain Review (`js-chain-review`) · Legacy Experimental Capability

> **Status notice**: This Skill consumes `probe` / `.harness/suspects.json` and `diff-plan` outputs produced by the **legacy experimental package (`packages/js-quality-harness`)**. The lightweight `js-quality-harness` (`0.4.0`) runner does **not** emit these artifacts. Use this Skill only when explicitly running that legacy package.

Run a narrow, signal-driven L2 review over Tier B suspects and structural deviations. Do **not** blindly scan the entire repository.

## 1. Trigger & Input Boundary

Consume only:
- `NEW_OR_MODIFIED_SUSPECT` entries from `harness probe` / `.harness/suspects.json` (never reopen `LEGACY_UNCHANGED` debt);
- Structural deviation entries from `harness diff-plan`.

## 2. Fixed Trace Path

For every signal or suspect, trace upstream in this exact order:

```text
Signal / suspect site
  → Upstream data source (API / URL / storage)
  → Domain transform & business rules (shared/)
  → State / cache owner
  → Parameter passing chain
  → Consuming component
```

## 3. Mandatory Verdict Format

1. **For scale / complexity signals** (`useState`, `props`, `hookReturnSize`, effective lines):
   - Answer explicitly: *"Is the consumer branching on too many inputs because an upstream query/domain model failed to converge state into a discriminated union or named property?"*
   - If YES: **reject local helper extraction** inside the consumer component and return the task to move ownership upstream.
2. **For Tier B escape hatches** (`useEffect`, `useLayoutEffect`, control `useRef`, timers/async, local `try/catch`, `as unknown as T`, `@ts-expect-error`):
   - Default stance is **eliminate**, not approve. Provide a concrete refactor removing the escape hatch whenever feasible.
   - Only when a genuine external DOM/SDK/physical timing requirement exists, output `ESCALATE_TO_LEDGER` with:
     - exact `id` and `astHash` from the probe output;
     - concise rationale (external system, cleanup guarantee, stale-async protection);
     - explicit instruction to register it in `.harness/escape-approvals.json` for human MR review.
