# `@tauruswood/js-quality-harness`

Private Phase 0A quality harness package for running deterministic, fail-closed checks over a single immutable Git snapshot (`worktree`, `index`, or explicit `commit` + `base`).

Authoritative specification: [`docs/plans/js-quality-harness-phase0.md`](../../docs/plans/js-quality-harness-phase0.md).

## Capabilities

- **`typecheck`**: Fail-closed TypeScript (`5.5.4`) checking via consumer config-graph preflight, read-only baseline matching (with `--update-baseline` rejected), and strict process/stdout/stderr classification.
- **`expressions`**: ESLint `10.13.0` + `typescript-eslint` `8.71.2` enforcement of `no-nested-ternary`, `harness/no-mixed-conditional`, and `harness/no-conditional-object`, supporting `full-file` and `changed-expression` (with pure-deletion `+b,0` gap detection and unchanged-diff token mapping).
- **`parameters`**: Core `max-params` (`countThis: "except-void"`) across `FunctionDeclaration`, `FunctionExpression`, `ArrowFunctionExpression`, `TSDeclareFunction`, and `TSFunctionType`, with 1-to-1 pairing (`stable-owner`, `unchanged-span`, `unique-structure`) and `INCOMPARABLE` ambiguity reporting.

## Requirements & Offline Setup

- **Node.js**: `24.19.0` (ESM, `node:test`)
- **pnpm**: `10.6.5` (`packageManager: "pnpm@10.6.5"`)

Install tool dependencies offline inside `packages/js-quality-harness`:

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
  --prepare-dependencies offline-install \
  --format json
```

### Flags

| Flag | Required | Values / Notes |
| --- | --- | --- |
| `--repo` | Yes | Path to target Git repository |
| `--target` | Yes | `worktree`, `index`, or explicit commit SHA |
| `--base` | Commit only | Base commit SHA (required for commit target; optional for `worktree`/`index`, defaults to `HEAD`) |
| `--policy` | Yes | Consumer-relative path to `quality-policy.json` |
| `--checks` | Yes | Non-empty comma-separated list of `typecheck`, `expressions`, `parameters` |
| `--scopes` | No | Comma-separated typecheck scopes (default `all`; must stay `all` when `typecheck` is not selected) |
| `--prepare-dependencies` | Yes | `offline-install` (required when `typecheck` is selected) or `none` (required when `typecheck` is not selected) |
| `--format` | No | `json` (only supported format) |

### Output & Exit Codes

- `stdout`: Always emits **one** JSON v1 `RunReport` object (`schemaVersion: 1`), including on invalid arguments.
- `stderr`: Human-readable error summary when `outcome === "tool-error"`.
- Exit codes:
  - `0` — `pass`
  - `1` — `violation`
  - `2` — `tool-error` (invalid args/policy, config error, baseline error, process/output error, dependency prep failure, `INPUT_CHANGED`, `CLEANUP_FAILED`, `SYNTAX_ERROR`, `INCOMPARABLE`, etc.)

## Policy Schema (`version: 1`)

```json
{
  "version": 1,
  "typecheck": {
    "baseline": "scripts/tsc-error-baseline.txt",
    "timeoutMs": 300000,
    "scopes": {
      "app": ["-b", "--force"],
      "test": ["-p", "tsconfig.test.json"]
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
  }
}
```

- All paths and globs are consumer-relative (absolute paths and `..` traversal are rejected).
- `typecheck` may be `null` only when `typecheck` is not selected; `expressions` may be `[]` only when `expressions` is not selected; `parameters` may be `null` only when `parameters` is not selected.

## Supported Consumer Layout (`offline-install`)

- Single-importer `pnpm@10.6.5` project with `package.json` and `pnpm-lock.yaml`, using `typescript@5.5.4`.
- Installed inside a disposable copy of the captured snapshot via `pnpm install --frozen-lockfile --offline --ignore-scripts`; the consumer's `node_modules` is never reused or linked.
- `pnpm-workspace.yaml`, `workspace:`/`link:`/`file:` protocols, `.pnpmfile.*`, and external `modules-dir`/`store-dir`/`virtual-store-dir` `.npmrc` overrides fail closed with `UNSUPPORTED_DEPENDENCY_LAYOUT`.

## Verification

From the repository root:

```bash
node --test packages/js-quality-harness/tests/*.test.mjs
node scripts/check-protocol-drift.mjs
```
