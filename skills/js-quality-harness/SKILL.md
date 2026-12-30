---
name: js-quality-harness
description: Lightweight, zero-dependency quality check runner that reuses the consumer repository's own ESLint, TypeScript, and existing rule configs to orchestrate checks, summarize results, and report actionable feedback. Never auto-installs packages or requires a separate npm package.
license: MIT
compatibility: Requires Node.js (ESM) and the consumer repository's own installed dependencies (eslint, typescript) and configs. Missing dependencies fail closed with an explicit install hint.
metadata:
  version: "0.4.0"
  source: "TaurusWood/agentic-dev-system"
---

# JS/TS Quality Harness (Lightweight)

Run a lightweight quality gate that **reuses the consumer repository's own ESLint, TypeScript, and existing configs**. This Skill ships zero-dependency scripts directly inside `scripts/` via Git—no separate npm package, no bundled `eslint`/`typescript-eslint`, and no local checkout of `agentic-dev-system` required.

## Responsibilities

- **Consumer repository owns**: `eslint`, `typescript`, ESLint config (`eslint.config.*` or `.eslintrc.*`), `tsconfig*.json`, plugins, and package installation.
- **Harness (`scripts/cli.mjs`) owns**: resolving consumer tools strictly inside the repository root, orchestrating `eslint` and `typecheck`, applying an optional read-only TS baseline, summarizing counts/outcomes, and reporting clear feedback.
- **Missing dependencies fail closed**: if `eslint`, `typescript`, or required configs are missing, exit `2` with an explicit hint naming the missing package and the repo's package manager. **Never auto-install dependencies.**

## Quick Usage

Resolve `SKILL_DIR` to this installed Skill directory (for project-level installs, typically `.agents/skills/js-quality-harness`), then run:

```bash
# Run both eslint and typecheck with human-readable summary
node "<SKILL_DIR>/scripts/cli.mjs" \
  --repo . \
  --format text

# Lint only changed JS/TS files vs HEAD (skip eslint cleanly if none changed)
node "<SKILL_DIR>/scripts/cli.mjs" \
  --repo . \
  --checks eslint \
  --changed \
  --format text

# Machine-readable JSON report (default --format json)
node "<SKILL_DIR>/scripts/cli.mjs" \
  --repo . \
  --checks eslint,typecheck
```

Flags:

- `[check]` — optional leading subcommand.
- `--repo <path>` — consumer repository root (defaults to current directory).
- `--checks <csv>` — subset of `eslint,typecheck` (defaults to both).
- `--changed` — for `eslint`, inspect only changed/untracked JS/TS files via `git diff` (against `--base` or `HEAD`).
- `--base <ref>` — base Git ref used with `--changed`.
- `--files <csv>` — explicit file/directory targets for `eslint`.
- `--scopes <csv>` — named `typecheck` scopes from policy (defaults to `all`).
- `--policy <rel-path>` — optional repo-relative `version: 1` policy JSON.
- `--format json|text` — output format (default `json`).
- `--update-baseline` — always rejected (exit `2`).

## Optional `quality-policy.json` (`version: 1`)

No policy file is required for standard projects:
- For `eslint`, existing repo config is auto-detected.
- For `typecheck`, `tsconfig.json` with `references` defaults to `["-b"]`; otherwise `["-p", "tsconfig.json", "--noEmit"]`.

Provide `--policy <rel-path>` only when overriding defaults:

```json
{
  "version": 1,
  "eslint": {
    "config": "eslint.config.mjs",
    "files": ["src"],
    "maxWarnings": 0,
    "timeoutMs": 300000
  },
  "typecheck": {
    "baseline": "scripts/tsc-error-baseline.txt",
    "timeoutMs": 300000,
    "scopes": {
      "app": ["-b"],
      "check": ["-p", "tsconfig.json", "--noEmit"]
    }
  }
}
```

Set `"eslint": null` or `"typecheck": null` to explicitly skip a check. Baseline files are read-only and accept `path(line N): TSxxxx` entries (configuration `.json` files are rejected).

## Exit Codes

- **`0` (`pass`)**: All selected checks passed (warnings do not fail unless `maxWarnings` is exceeded).
- **`1` (`violation`)**: Fixable ESLint or TypeScript violations not covered by a read-only baseline. Fix the reported code issues.
- **`2` (`tool-error`)**: Missing consumer dependency (`MISSING_DEPENDENCY`), missing/broken config (`CONFIG_ERROR`), invalid arguments/policy (`INVALID_ARGUMENT` / `INVALID_POLICY`), baseline error (`BASELINE_ERROR`), syntax/fatal parse error (`SYNTAX_ERROR`), or process/output failure (`PROCESS_ERROR` / `OUTPUT_ERROR`). **Never treat exit `2` as pass.**
