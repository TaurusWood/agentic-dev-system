# `@tauruswood/js-quality-harness` (Legacy Experimental Package)

> **Status notice (2026-12-30)**: Skill distribution has moved to the lightweight, zero-dependency runner under [`skills/js-quality-harness/scripts/`](../../skills/js-quality-harness/SKILL.md), which reuses each consumer repository's own ESLint, TypeScript, and configs via Git without publishing an npm package. This directory is retained as historical/experimental reference only.

Quality harness package for running deterministic, fail-closed checks and structural governance workflows over a Git repository (`worktree`, `index`, or explicit `commit` + `base`).

Authoritative specifications:
- Full roadmap & subsystem design: [`docs/plans/js-quality-harness-plan-v1.md`](../../docs/plans/js-quality-harness-plan-v1.md)
- Roadmap landing status: [`docs/plans/js-quality-harness-roadmap-status.md`](../../docs/plans/js-quality-harness-roadmap-status.md)
- Phase 0B specification (pure typecheck contract): [`docs/plans/js-quality-harness-phase0b.md`](../../docs/plans/js-quality-harness-phase0b.md)

## Capabilities

- **Consumer repository owns**: package manager (`pnpm`/`npm`/`yarn`/`bun`), dependency installation, monorepo/workspace layout, and any build/codegen prerequisites required by `typecheck`.
- **Snapshot checks (`check`, zero consumer `node_modules` dependency)**:
  - **`expressions`**: `no-nested-ternary`, `harness/no-mixed-conditional`, `harness/no-conditional-object` (`full-file` / `changed-expression` with deletion gap & unchanged-diff token mapping).
  - **`parameters`**: Core `max-params` (`countThis: "except-void"`) with 1-to-1 cross-version pairing and `INCOMPARABLE` ambiguity reporting.
  - **`structure`**: `harness/one-component-per-file`, `max-lines` (250), `max-lines-per-function` (80), `complexity` (15), `max-depth` (2), `harness/max-component-props` (8), `harness/max-use-state` (3), `harness/no-inline-svg` (with `ignores`).
  - **`practices`**: `harness/no-silent-catch`, `harness/condition-inputs` (4), `harness/cognitive-complexity` (15), `harness/max-comment-lines` (10), `harness/ban-ts-comment` (`@ts-ignore`/`@ts-nocheck`), `harness/no-nested-component`, `harness/no-array-index-key`, `harness/no-render-ref-access` (allows `if (ref.current === null)` lazy init), `harness/no-timer-abuse`, `harness/no-skipped-tests` (when enabled with explicit `files`, uses its own `files`/`ignores` independently of top-level `practices.ignores` without running production rules on test-only files), `harness/no-generic-util-file` (new/renamed only).
  - **`dependencies`**: Pure AST graph checks: `harness/no-circular-dependency`, `harness/component-directory-imports`, `harness/no-restricted-imports` (`disallow` supports exact/prefix strings, wildcard prefixes with trailing `/**` or `/*` where prefix `*` matches a single path segment and `/**` covers the target and descendants, and general `*` wildcard matching), `harness/no-restricted-globals`, `harness/no-unused-exports`.
- **Consumer compiler gate**:
  - **`typecheck`**: Fail-closed `tsc` wrapper using the consumer's pre-installed `typescript` (nearest-upward resolution inside `repoRoot`, API capability checks, config-graph preflight, read-only baseline, `--update-baseline` rejected, `WORKTREE_MISMATCH` guard for `index`/`commit`).
- **Subsystem CLI workflows**:
  - **`probe` / `approve` / `verify`**: Tier B escape-hatch & scale-signal scanning with baseline AST diff (`LEGACY_UNCHANGED` vs `NEW_OR_MODIFIED_SUSPECT`), `.harness/escape-approvals.json` ledger registration, and CI re-scan verification (never trusts `.harness/suspects.json`).
  - **`guard-tests`**: Multi-root frozen test contract & support dependency checker (`*.rule.test.*`, test/tsconfig configs, static `setupFiles`/`globalSetup`/`environment`/`snapshotSerializers`), stopping traversal at declared `sutFiles`, blocking self-modification of `guardTests` policy.
  - **`index`**: Pure static AST module structure & rule-test anchor index with mandatory blind-spot markers (`[未关联 rule.test...]`, `[存在动态引用...]`) and `--check` drift enforcement.
  - **`diff-plan`**: Compares a 1-page TS signature tree plan against actual snapshot exports, component props, and state calls.

## Tool Package Setup

Tool runtime dependencies are installed inside `packages/js-quality-harness` only (separate from consumer repositories):

- **Node.js**: `24.19.0` (ESM, `node:test`)
- **pnpm**: `10.6.5` (tool package `packageManager: "pnpm@10.6.5"`)

```bash
cd packages/js-quality-harness
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm --version
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile --offline --ignore-scripts
```

## Exports (`.`)

- `runChecks(options)`
- `runProbe(options)`
- `approveEscape(options)`
- `verifyEscapes(options)`
- `runGuardTests(options)`
- `buildModuleIndex(options)`
- `runDiffPlan(options)`
- `./typecheck` -> `checkTypes(ctx, policy, scopes)`

## CLI (`src/cli.mjs`)

Default (no subcommand) is equivalent to `check`:

```bash
# Checks (default subcommand)
node packages/js-quality-harness/src/cli.mjs [check] \
  --repo /path/to/repo --target worktree --policy quality-policy.json \
  --checks typecheck,expressions,parameters,structure,practices,dependencies \
  --scopes all --format json

# Tier B probe / approve / verify
node packages/js-quality-harness/src/cli.mjs probe --repo /path/to/repo --policy quality-policy.json [--write]
node packages/js-quality-harness/src/cli.mjs approve --repo /path/to/repo --policy quality-policy.json --id <suspect-id-or-astHash> --reason "..."
node packages/js-quality-harness/src/cli.mjs verify --repo /path/to/repo --policy quality-policy.json --target <commit> --base <base>

# Multi-root test support freeze
node packages/js-quality-harness/src/cli.mjs guard-tests --repo /path/to/repo --policy quality-policy.json [--allow-freeze-break]

# Module structure & rule-test index
node packages/js-quality-harness/src/cli.mjs index --repo /path/to/repo --domain billing --scope src [--output .harness/cache/billing.index.md] [--write | --check]

# 1-page signature tree plan check
node packages/js-quality-harness/src/cli.mjs diff-plan --repo /path/to/repo --plan plan.txt
```

### Exit Codes

- `0` — `pass`
- `1` — `violation` (`TS*`, `RULE_VIOLATION`, `FROZEN_TEST_MODIFIED`)
- `2` — `tool-error` (`INVALID_ARGUMENT`, `INVALID_POLICY`, `CONFIG_ERROR`, `BASELINE_ERROR`, `PROCESS_ERROR`, `OUTPUT_ERROR`, `DEPENDENCY_PREPARATION_FAILED`, `WORKTREE_MISMATCH`, `INPUT_CHANGED`, `CLEANUP_FAILED`, `SYNTAX_ERROR`, `INCOMPARABLE`)

## Verification

```bash
node --test packages/js-quality-harness/tests/*.test.mjs
node scripts/check-protocol-drift.mjs
```
