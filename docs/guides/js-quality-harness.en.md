# JS/TS Quality Harness Guide

[`packages/js-quality-harness`](../../packages/js-quality-harness/README.md) is the standalone Phase 0A quality-check package built in this repository. It runs fail-closed TypeScript, expression, and parameter-count checks over a single immutable Git snapshot session.

> Authoritative specification: [Phase 0A implementation spec](../plans/js-quality-harness-phase0.md). This guide covers quick start and usage.

## 1. What it provides

- **Single immutable snapshot**: Captures `worktree`, `index`, or explicit `commit` + `base` once, computes `targetIdentity`, shares that snapshot across all selected checks, and re-verifies the original input before reporting (`INPUT_CHANGED` / exit `2` on mid-run changes).
- **Isolated dependency preparation**: When `typecheck` is selected, installs consumer dependencies offline inside a disposable tree via `pnpm install --frozen-lockfile --offline --ignore-scripts` without reusing or modifying the consumer's `node_modules`.
- **Fail-closed classification**: Separates rule/type violations (exit `1`) from configuration, baseline, process, syntax, or ambiguity errors (exit `2`), and rejects `--update-baseline`.

## 2. Included checks

| Check | Coverage |
| --- | --- |
| `typecheck` | Config-graph preflight (`extends` / `references` / output confinement), read-only baseline matching, and strict `tsc` process/output classification |
| `expressions` | `no-nested-ternary`, `harness/no-mixed-conditional`, and `harness/no-conditional-object` with `full-file` and `changed-expression` modes (including `+b,0` pure-deletion gaps and unchanged-diff token mapping) |
| `parameters` | Core `max-params` (`countThis: "except-void"`), 1-to-1 function pairing (`stable-owner`, `unchanged-span`, `unique-structure`), and `INCOMPARABLE` ambiguity detection |

Current status: `T1`–`T4` are implemented and independently reviewed in this repository (`30/30` tests passing); `T5` (thin integration in REIO and real CI verification) is blocked on REIO frozen dependencies and CI prerequisites.

## 3. Setup and tests

Verify pinned `pnpm@10.6.5` and install tool dependencies offline inside `packages/js-quality-harness`:

```bash
cd packages/js-quality-harness
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm --version
COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_NETWORK=0 pnpm install --frozen-lockfile --offline --ignore-scripts
```

Run the test suite from the repository root:

```bash
node --test packages/js-quality-harness/tests/*.test.mjs
```

## 4. CLI and programmatic usage

### CLI

```bash
node packages/js-quality-harness/src/cli.mjs \
  --repo /path/to/consumer-repo \
  --target worktree \
  --policy quality-policy.json \
  --checks typecheck,expressions,parameters \
  --scopes all \
  --prepare-dependencies offline-install \
  --format json
```

- **Commit target**: Pass `--target <commit-sha> --base <base-sha>`.
- **AST-only runs**: When running only `expressions` and/or `parameters`, pass `--prepare-dependencies none` (and `--scopes all` or omit `--scopes`).
- **Output & exit codes**: `stdout` emits a single JSON v1 `RunReport`; `stderr` receives tool-error summaries. Exit `0` = pass, `1` = violation, `2` = tool-error.

### Programmatic API

```js
import { runChecks } from "@tauruswood/js-quality-harness";

const report = await runChecks({
  repoRoot: "/path/to/consumer-repo",
  target: "worktree",
  policyPath: "quality-policy.json",
  checks: ["typecheck", "expressions", "parameters"],
  scopes: ["all"],
  prepareDependencies: "offline-install",
});
```

## 5. Policy file (`quality-policy.json`)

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

All paths and globs must stay relative to the consumer repository root. See the [package README](../../packages/js-quality-harness/README.md) and [Phase 0A spec](../plans/js-quality-harness-phase0.md) for full details.
