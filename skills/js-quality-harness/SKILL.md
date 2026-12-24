---
name: js-quality-harness
description: Run fail-closed TypeScript, expression, max-params, and structure quality checks on a Git repository using @tauruswood/js-quality-harness. Use when configuring quality-policy.json, running the JS/TS quality harness CLI or runChecks API, or diagnosing exit-code 1/2 violations and tool-errors.
license: MIT
compatibility: Requires a local checkout of TaurusWood/agentic-dev-system (packages/js-quality-harness) with its own runtime dependencies installed. Consumer package managers, TypeScript versions, and repository layouts are owned by the consumer repository.
metadata:
  version: "0.2.0"
  source: "TaurusWood/agentic-dev-system"
---

# JS/TS Quality Harness

Run deterministic, fail-closed `typecheck`, `expressions`, `parameters`, and `structure` checks on a Git repository (`worktree`, `index`, or explicit `commit` + `base`).

Authoritative package & specification:
- Tool setup, exports & CLI reference: `packages/js-quality-harness/README.md`
- Phase 0B specification: `docs/plans/js-quality-harness-phase0b.md`

## 1. Boundary of Responsibility

- **Consumer repository owns**: its package manager, dependency installation, monorepo/workspace layout, TypeScript compiler, and any generated files or build outputs required for type-checking (e.g., workspace `dist/` artifacts or generated client types).
- **This harness owns**:
  - `expressions`, `parameters`, and `structure`: evaluated strictly over the captured Git snapshot (`worktree`, `index`, or `commit`), with no dependency on the consumer's `node_modules`.
  - `typecheck`: fail-closed `tsc` gate wrapper over the consumer's prepared working tree, using the consumer's own `typescript` compiler (never installing dependencies and never falling back to the harness's own `node_modules`).
- Missing prerequisites, invalid configs, or mismatched targets always fail closed with exit `2`.

## 2. Locate the Harness Package

1. Resolve the package root via `JS_QUALITY_HARNESS_ROOT` (pointing to `<agentic-dev-system>/packages/js-quality-harness`) or the user's local checkout of `TaurusWood/agentic-dev-system`. If neither is available, stop and ask for the local checkout path.
2. Follow `packages/js-quality-harness/README.md` to ensure the tool package's own runtime dependencies are installed inside that package directory.

## 3. Configure `quality-policy.json` (`version: 1`)

All paths and globs must be relative to the consumer repository root (no absolute paths or `..` traversal):

```json
{
  "version": 1,
  "typecheck": {
    "baseline": "scripts/tsc-error-baseline.txt",
    "timeoutMs": 300000,
    "scopes": {
      "app": ["-p", "packages/app/tsconfig.json", "--noEmit"],
      "build": ["-b", "--force"]
    }
  },
  "expressions": [
    {
      "rule": "no-nested-ternary",
      "mode": "changed-expression",
      "files": ["src/**/*.{ts,tsx}"],
      "ignores": []
    },
    {
      "rule": "harness/no-mixed-conditional",
      "mode": "changed-expression",
      "files": ["src/**/*.{ts,tsx}"],
      "ignores": []
    },
    {
      "rule": "harness/no-conditional-object",
      "mode": "changed-expression",
      "files": ["src/**/*.{ts,tsx}"],
      "ignores": []
    }
  ],
  "parameters": {
    "files": ["src/**/*.{ts,tsx}"],
    "ignores": [],
    "limit": 4
  },
  "structure": {
    "files": ["src/**/*.{ts,tsx}"],
    "ignores": [],
    "rules": {
      "oneComponentPerFile": true,
      "maxFileLines": 250,
      "maxFunctionLines": 80,
      "complexity": 15,
      "maxDepth": 2,
      "maxComponentProps": 8,
      "maxUseState": 3,
      "noInlineSvg": {
        "enabled": true,
        "files": ["src/**/*.tsx"],
        "ignores": ["src/components/icons/**"]
      }
    }
  }
}
```

Rules:
- Set `"typecheck": null` only when `typecheck` is not selected; `"expressions": []` only when `expressions` is not selected; `"parameters": null` only when `parameters` is not selected; `"structure"` may be omitted or `null` only when `structure` is not selected.
- Individual entries under `structure.rules` are optional and accept `false`/`null` to disable.
- `typecheck.scopes` argv accepts `["-p", "<relative.json>"]`, `["-p", "<relative.json>", "--noEmit"]`, or `["-b", "<optional-relative.json>"?, "--force"?]`.
- Same expression `rule` matching the same file under both `full-file` and `changed-expression` fails with `INVALID_POLICY`.

## 4. Run Checks via `cli.mjs` or `runChecks`

```bash
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" \
  --repo /path/to/consumer-repo \
  --target worktree \
  --policy quality-policy.json \
  --checks typecheck,expressions,parameters,structure \
  --scopes all \
  --format json
```

Target modes:
- `--target worktree`: local uncommitted changes vs `HEAD` (recommended for local full checks including `typecheck`).
- `--target index`: staged index vs `HEAD` (for pre-commit). `expressions`, `parameters`, and `structure` always inspect the staged snapshot even under partial staging; `typecheck` requires the working tree to match the index, otherwise it fails closed with `WORKTREE_MISMATCH`.
- `--target <commit-sha> --base <base-sha>`: explicit commit range (for CI). `expressions`, `parameters`, and `structure` read directly from the commits; `typecheck` requires a clean checkout matching `<commit-sha>`, otherwise it fails closed with `WORKTREE_MISMATCH`.
- `--update-baseline` is always rejected; never modify `tsc-error-baseline.txt` to silence failures.

## 5. Interpret JSON v1 `RunReport` and Exit Codes

`stdout` emits exactly one JSON v1 `RunReport` object (`schemaVersion: 1`); `stderr` carries tool-error summaries.

- **Exit `0` (`pass`)**: No violations and no tool-errors.
- **Exit `1` (`violation`)**: Fixable code violations (`TS*` diagnostics not in read-only baseline, or `RULE_VIOLATION` for the 3 expression rules / `max-params`). Fix the code; inline `eslint-disable` comments are ignored by the harness.
- **Exit `2` (`tool-error`)**: Fail-closed configuration, environment, ambiguity, or input failure. Never treat exit `2` as pass:
  - `DEPENDENCY_PREPARATION_FAILED`: Consumer `node_modules/typescript` is missing, escapes the repository root, or lacks the required compiler API. Ensure the consumer repository's dependencies and build prerequisites are installed.
  - `WORKTREE_MISMATCH`: `typecheck` was requested with `--target index` or `--target <commit>` while the working tree differs from the target snapshot. Stage all changes, check out the exact target commit cleanly, or run `expressions,parameters` separately for partial staging.
  - `INCOMPARABLE`: `parameters` found an unmatched `after > limit` function alongside deleted `before` candidates with `count >= after` (`metric.candidates` lists them); either reduce parameters or preserve function identity.
  - `INPUT_CHANGED`: Repository files, index, or target commit changed while checks were running; re-run on a quiet tree.
