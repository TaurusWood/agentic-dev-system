---
name: js-quality-harness
description: Run fail-closed TypeScript, expression, max-params, structure, practices, dependencies, Tier B probe/ledger, guard-tests, module index, and diff-plan checks on a Git repository using @tauruswood/js-quality-harness. Use when configuring quality-policy.json, running the JS/TS quality harness CLI or API, or diagnosing exit-code 1/2 violations and tool-errors.
license: MIT
compatibility: Requires a local checkout of TaurusWood/agentic-dev-system (packages/js-quality-harness) with its own runtime dependencies installed. Consumer package managers, TypeScript versions, and repository layouts are owned by the consumer repository.
metadata:
  version: "0.3.0"
  source: "TaurusWood/agentic-dev-system"
---

# JS/TS Quality Harness

Run deterministic, fail-closed quality checks and structural governance workflows on a Git repository (`worktree`, `index`, or explicit `commit` + `base`).

Authoritative package & specification:
- Tool setup, exports & CLI reference: `packages/js-quality-harness/README.md`
- Full roadmap & status: `docs/plans/js-quality-harness-roadmap-status.md`
- L2 Tier B review companion skill: `skills/js-chain-review/SKILL.md`

## 1. Boundary of Responsibility

- **Consumer repository owns**: its package manager, dependency installation, monorepo/workspace layout, TypeScript compiler, and any generated files or build outputs required for type-checking.
- **This harness owns**:
  - Snapshot-only checks (`expressions`, `parameters`, `structure`, `practices`, `dependencies`): evaluated strictly over the captured Git snapshot with zero dependency on the consumer's `node_modules`.
  - `typecheck`: fail-closed `tsc` gate wrapper over the consumer's prepared working tree, using the consumer's own `typescript` compiler (never installing dependencies or falling back to the harness's own `node_modules`).
  - Governance workflows: `probe` / `approve` / `verify` (Tier B ledger), `guard-tests` (multi-root test contract freeze), `index` (module structure & rule-test anchor index), and `diff-plan` (1-page signature tree comparison).
- Missing prerequisites, invalid configs, or mismatched targets always fail closed with exit `2`.

## 2. Locate the Harness Package

1. Resolve the package root via `JS_QUALITY_HARNESS_ROOT` (pointing to `<agentic-dev-system>/packages/js-quality-harness`) or the user's local checkout of `TaurusWood/agentic-dev-system`. If neither is available, stop and ask for the local checkout path.
2. Follow `packages/js-quality-harness/README.md` to ensure the tool package's own runtime dependencies are installed inside that package directory.

## 3. Configure `quality-policy.json` (`version: 1`)

All paths and globs must be relative to the consumer repository root (no absolute paths or `..` traversal). Optional sections may be omitted or set to `null` when not selected:

- `typecheck`: `{ baseline, timeoutMs, scopes }` (`-p <rel.json> [--noEmit]` or `-b [rel.json] [--force]`)
- `expressions`: `[{ rule, mode, files, ignores }]`
- `parameters`: `{ files, ignores, limit }`
- `structure`: `{ files, ignores, rules: { oneComponentPerFile, maxFileLines, maxFunctionLines, complexity, maxDepth, maxComponentProps, maxUseState, noInlineSvg } }`
- `practices`: `{ files, ignores, rules: { noSilentCatch, conditionInputs, cognitiveComplexity, maxCommentLines, banTsComment, noNestedComponent, noArrayIndexKey, noRenderRefAccess, noTimerAbuse, noSkippedTests, noGenericUtilFiles } }`
- `dependencies`: `{ files, ignores, noCircular, componentDirectoryImports, restrictedImports, restrictedGlobals, noUnusedExports }`
- `probe`: `{ files, ignores, ledgerPath, suspectsPath, thresholds }`
- `guardTests`: `{ ruleTestFiles, configFiles, sutFiles, supportFiles, ignores }`

See `packages/js-quality-harness/README.md` for full examples and default values.

## 4. Run Checks & Subcommands via `cli.mjs`

```bash
# Main checks (default subcommand)
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" \
  --repo /path/to/consumer-repo --target worktree --policy quality-policy.json \
  --checks typecheck,expressions,parameters,structure,practices,dependencies \
  --scopes all --format json

# Tier B escape-hatch workflow
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" probe --repo /path/to/consumer-repo --policy quality-policy.json [--write]
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" approve --repo /path/to/consumer-repo --policy quality-policy.json --id <id-or-astHash> --reason "..."
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" verify --repo /path/to/consumer-repo --policy quality-policy.json --target <commit> --base <base>

# Multi-root test freeze, module index, and signature-tree diff
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" guard-tests --repo /path/to/consumer-repo --policy quality-policy.json
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" index --repo /path/to/consumer-repo --domain <name> --scope <dir> [--write | --check]
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" diff-plan --repo /path/to/consumer-repo --plan <plan.txt>
```

Target modes:
- `--target worktree`: local uncommitted changes vs `HEAD` (recommended for full local checks including `typecheck`).
- `--target index`: staged index vs `HEAD` (for pre-commit). Snapshot checks inspect the staged index even under partial staging; `typecheck` fails closed with `WORKTREE_MISMATCH` if the working tree differs from the index.
- `--target <commit-sha> --base <base-sha>`: explicit commit range (for CI). Snapshot checks read from commits; `typecheck` requires a clean checkout matching `<commit-sha>`.
- `--update-baseline` is always rejected; inline `eslint-disable` comments are ignored.

## 5. Interpret Exit Codes

- **Exit `0` (`pass`)**: No violations and no tool-errors.
- **Exit `1` (`violation`)**: Fixable violations (`TS*`, `RULE_VIOLATION`, `FROZEN_TEST_MODIFIED`).
- **Exit `2` (`tool-error`)**: Fail-closed configuration, environment, ambiguity, or input failure (`DEPENDENCY_PREPARATION_FAILED`, `WORKTREE_MISMATCH`, `INCOMPARABLE`, `INPUT_CHANGED`, `CONFIG_ERROR`, `SYNTAX_ERROR`, etc.). Never treat exit `2` as pass.
