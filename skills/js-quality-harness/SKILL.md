---
name: js-quality-harness
description: Run fail-closed TypeScript, expression, and max-params quality checks on a Git repository using @tauruswood/js-quality-harness over a single immutable worktree, index, or commit snapshot. Use when setting up quality-policy.json, running the JS/TS quality harness CLI or runChecks API, or diagnosing exit-code 1/2 violations and tool-errors.
license: MIT
compatibility: Requires Node.js 24.x, pnpm 10.6.5, and a local checkout of TaurusWood/agentic-dev-system (packages/js-quality-harness) with offline-installed dependencies. Supports single-importer pnpm 10.6.5 + TypeScript 5.5.4 consumers for typecheck; expressions and parameters require no consumer dependency install.
metadata:
  version: "0.1.0"
  source: "TaurusWood/agentic-dev-system"
---

# JS/TS Quality Harness

Run deterministic, fail-closed `typecheck`, `expressions`, and `parameters` checks over a single immutable Git snapshot (`worktree`, `index`, or explicit `commit` + `base`).

Authoritative package & spec:
- Package entrypoint & CLI: `packages/js-quality-harness/README.md`
- Phase 0A specification: `docs/plans/js-quality-harness-phase0.md`

## 1. Locate and verify the harness package

This Skill drives the local `@tauruswood/js-quality-harness` package; it does not bundle `node_modules` inside `~/.agents/skills/`.

1. Resolve the package root via `JS_QUALITY_HARNESS_ROOT` (pointing to `<agentic-dev-system>/packages/js-quality-harness`) or the user's local checkout of `TaurusWood/agentic-dev-system`. If neither is available, stop and ask for the local checkout path.
2. Verify tool runtime dependencies offline inside that package directory before running checks:

```bash
cd "$JS_QUALITY_HARNESS_ROOT"
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm --version # must be 10.6.5
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile --offline --ignore-scripts
```

## 2. Check consumer compatibility before running

- **`expressions` / `parameters` only**: Works on any Git repository with a valid `HEAD`; pass `--prepare-dependencies none` and `--scopes all` (or omit `--scopes`).
- **`typecheck` included**: Pass `--prepare-dependencies offline-install`. The consumer repository must be a **single-importer `pnpm@10.6.5`** project with `package.json`, `pnpm-lock.yaml`, and `typescript@5.5.4` available in the local pnpm store.
  - `pnpm-workspace.yaml`, `workspace:`/`link:`/`file:` dependency protocols, `.pnpmfile.*`, and external `modules-dir`/`store-dir`/`virtual-store-dir` `.npmrc` settings are rejected with `UNSUPPORTED_DEPENDENCY_LAYOUT` (exit `2`).
  - Never fall back to linking the consumer's local `node_modules` or running online installs during gated checks.

## 3. Configure `quality-policy.json` (`version: 1`)

All paths and globs must be relative to the consumer repository root (no absolute paths or `..` traversal):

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
  }
}
```

Rules:
- Set `"typecheck": null` only when `typecheck` is not selected; `"expressions": []` only when `expressions` is not selected; `"parameters": null` only when `parameters` is not selected.
- `typecheck.scopes` argv only accepts `["-p", "<relative.json>"]` or `["-b", "<optional-relative.json>"?, "--force"?]`.
- Same expression `rule` matching the same file under both `full-file` and `changed-expression` fails with `INVALID_POLICY`.

## 4. Run checks via `cli.mjs` or `runChecks`

```bash
node "$JS_QUALITY_HARNESS_ROOT/src/cli.mjs" \
  --repo /path/to/consumer-repo \
  --target worktree \
  --policy quality-policy.json \
  --checks typecheck,expressions,parameters \
  --scopes all \
  --prepare-dependencies offline-install \
  --format json
```

- `--target worktree`: local uncommitted changes vs `HEAD` (use for local pre-check).
- `--target index`: staged index vs `HEAD` (use for pre-commit).
- `--target <commit-sha> --base <base-sha>`: explicit commit range vs unique merge-base (use in CI).
- `--update-baseline` is always rejected; never modify `tsc-error-baseline.txt` to silence failures.

## 5. Interpret JSON v1 `RunReport` and exit codes

`stdout` emits exactly one JSON v1 `RunReport` object (`schemaVersion: 1`); `stderr` carries tool-error summaries.

- **Exit `0` (`pass`)**: No violations and no tool-errors.
- **Exit `1` (`violation`)**: Fixable code violations (`TS*` diagnostics not in read-only baseline, or `RULE_VIOLATION` for the 3 expression rules / `max-params`). Fix the code; inline `eslint-disable` comments are ignored by the harness.
- **Exit `2` (`tool-error`)**: Fail-closed tool/environment/ambiguity failure (`CONFIG_ERROR`, `BASELINE_ERROR`, `PROCESS_ERROR`, `OUTPUT_ERROR`, `DEPENDENCY_PREPARATION_FAILED`, `INPUT_CHANGED`, `CLEANUP_FAILED`, `SYNTAX_ERROR`, `INCOMPARABLE`, `UNSUPPORTED_DEPENDENCY_LAYOUT`, `INVALID_POLICY`, `INVALID_ARGUMENT`). Never treat exit `2` as pass:
  - `INCOMPARABLE`: `parameters` found an unmatched `after > limit` function alongside deleted `before` candidates with `count >= after` (`metric.candidates` lists them); either reduce parameters or clarify/preserve function identity.
  - `INPUT_CHANGED`: Repository files or index changed while checks were running; re-run on a quiet tree.
  - `DEPENDENCY_PREPARATION_FAILED`: Missing offline pnpm store tarball, lockfile mismatch, or skipped lifecycle-generated artifact.
