# `@tauruswood/js-quality-harness`

Quality harness package for running deterministic, fail-closed `typecheck`, `expressions`, `parameters`, and `structure` checks over a Git repository (`worktree`, `index`, or explicit `commit` + `base`).

Authoritative specifications:
- Phase 0B specification (current): [`docs/plans/js-quality-harness-phase0b.md`](../../docs/plans/js-quality-harness-phase0b.md)
- Phase 0A specification (historical baseline): [`docs/plans/js-quality-harness-phase0.md`](../../docs/plans/js-quality-harness-phase0.md)

## Responsibilities

- **Consumer repository owns**: package manager (`pnpm`/`npm`/`yarn`/`bun`), dependency installation, monorepo/workspace layout, and any build/codegen prerequisites required by `typecheck` (e.g., workspace `dist/` outputs or generated Prisma client types).
- **This harness owns**:
  - **`expressions`**: ESLint `10.13.0` + `typescript-eslint` `8.71.2` enforcement of `no-nested-ternary`, `harness/no-mixed-conditional`, and `harness/no-conditional-object` over an immutable Git snapshot (`full-file` or `changed-expression` with pure-deletion `+b,0` gap detection and unchanged-diff token mapping).
  - **`parameters`**: Core `max-params` (`countThis: "except-void"`) across `FunctionDeclaration`, `FunctionExpression`, `ArrowFunctionExpression`, `TSDeclareFunction`, and `TSFunctionType` over an immutable Git snapshot, with 1-to-1 pairing (`stable-owner`, `unchanged-span`, `unique-structure`) and `INCOMPARABLE` ambiguity reporting.
  - **`structure`**: Configurable snapshot-based structural checks over matched files: `harness/one-component-per-file`, `max-lines` (effective lines, default `250`), `max-lines-per-function` (effective lines, default `80`), `complexity` (default `15`), `max-depth` (default `2`), `harness/max-component-props` (default `8`), `harness/max-use-state` (default `3`), and `harness/no-inline-svg` (default `**/*.tsx` with configurable `ignores`).
  - **`typecheck`**: Fail-closed `tsc` gate wrapper using the consumer repository's pre-installed `typescript` (no package installation, no version pinning, no fallback to the harness's own `node_modules`). Performs nearest-upward compiler resolution inside `repoRoot`, compiler API capability checks, config-graph preflight, read-only baseline matching (with `--update-baseline` rejected), and strict process/stdout/stderr classification.

## Tool Package Setup

Tool runtime dependencies are installed inside `packages/js-quality-harness` only (separate from consumer repositories):

- **Node.js**: `24.19.0` (ESM, `node:test`)
- **pnpm**: `10.6.5` (tool package `packageManager: "pnpm@10.6.5"`)

```bash
cd packages/js-quality-harness
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm --version
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile --offline --ignore-scripts
```

## Exports

- **`.` (`./src/run-checks.mjs`)**: `runChecks(options)` -> `Promise<RunReport>` (JSON v1).
- **`./typecheck` (`./src/typecheck/check-types.mjs`)**: `checkTypes(ctx, policy, scopes)` -> `Promise<CheckResult>` (for internal/unit usage over a prepared `CheckContext`).

## CLI (`src/cli.mjs`)

```bash
node packages/js-quality-harness/src/cli.mjs \
  --repo /path/to/repo \
  --target worktree \
  --policy quality-policy.json \
  --checks typecheck,expressions,parameters \
  --scopes all \
  --format json
```

### Flags

| Flag | Required | Values / Notes |
| --- | --- | --- |
| `--repo` | Yes | Path to target Git repository root |
| `--target` | Yes | `worktree`, `index`, or explicit commit SHA |
| `--base` | Commit only | Base commit SHA (required for commit target; optional for `worktree`/`index`, defaults to `HEAD`) |
| `--policy` | Yes | Consumer-relative path to `quality-policy.json` |
| `--checks` | Yes | Non-empty comma-separated list of `typecheck`, `expressions`, `parameters`, `structure` |
| `--scopes` | No | Comma-separated typecheck scopes (default `all`; must stay `all` when `typecheck` is not selected) |
| `--format` | No | `json` (only supported format) |

Passing the removed Phase 0A `--prepare-dependencies` flag (or `options.prepareDependencies` in `runChecks`) fails closed with `INVALID_ARGUMENT` (exit `2`).

### Output & Exit Codes

- `stdout`: Always emits **one** JSON v1 `RunReport` object (`schemaVersion: 1`), including on invalid arguments.
- `stderr`: Human-readable error summary when `outcome === "tool-error"`.
- Exit codes:
  - `0` — `pass`
  - `1` — `violation`
  - `2` — `tool-error` (e.g., `INVALID_ARGUMENT`, `INVALID_POLICY`, `CONFIG_ERROR`, `BASELINE_ERROR`, `PROCESS_ERROR`, `OUTPUT_ERROR`, `DEPENDENCY_PREPARATION_FAILED`, `WORKTREE_MISMATCH`, `INPUT_CHANGED`, `CLEANUP_FAILED`, `SYNTAX_ERROR`, `INCOMPARABLE`)

## Policy Schema (`version: 1`)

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

- All paths and globs are consumer-relative (absolute paths and `..` traversal are rejected).
- `typecheck` may be `null` only when `typecheck` is not selected; `expressions` may be `[]` only when `expressions` is not selected; `parameters` / `structure` may be omitted or `null` only when not selected.
- Inside `structure.rules`, omitted fields use the defaults shown above; pass `false` or `null` to disable an individual rule.
- `typecheck.scopes` argv accepts `["-p", "<relative.json>"]`, `["-p", "<relative.json>", "--noEmit"]`, or `["-b", "<optional-relative.json>"?, "--force"?]`.

## Consumer Typecheck Contract

- `expressions`, `parameters`, and `structure` always read from the captured Git snapshot (`worktree`, `index`, or `commit` + `base`), including partial staging, with zero dependency on the consumer's `node_modules`.
- `typecheck` runs against the consumer's prepared `repoRoot` (supporting single-package and monorepo/workspace layouts):
  - `node_modules/typescript` is resolved nearest-upward from each scope's `tsconfig` directory up to `repoRoot` and must remain confined inside `repoRoot` (no escaping symlinks).
  - The resolved compiler must provide a valid `package.json` (`name: "typescript"`, non-empty `version`) and the required TypeScript compiler API (`readConfigFile`, `parseJsonConfigFileContent`, `createProgram`, `resolveProjectReferencePath`, `flattenDiagnosticMessageText`, `sys`); otherwise `typecheck` fails closed with `DEPENDENCY_PREPARATION_FAILED` (exit `2`).
  - When `--target` is `index` or `commit`, `typecheck` verifies that the working tree identity matches the target snapshot identity before execution (and again after); mismatches fail closed with `WORKTREE_MISMATCH` (exit `2`) before running `tsc` (or `INPUT_CHANGED` if mutated mid-run).

## Verification

From the repository root:

```bash
node --test packages/js-quality-harness/tests/*.test.mjs
node scripts/check-protocol-drift.mjs
```
