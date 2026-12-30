# JS/TS Quality Harness Guide (Lightweight)

> Current Skill entrypoint: [skills/js-quality-harness/SKILL.md](../../skills/js-quality-harness/SKILL.md).
> The legacy experimental package [`packages/js-quality-harness`](../../packages/js-quality-harness/README.md) is kept for reference only; it is no longer required for Skill distribution and is not published as an npm package.

## 1. Design boundaries

- **Reuse consumer tooling**: Resolves and runs the consumer repository's own `eslint`, `typescript`, and existing configs (`eslint.config.*` / `.eslintrc.*`, `tsconfig*.json`).
- **Orchestrate, summarize, report**: Coordinates checks, applies an optional read-only TS baseline, aggregates counts, and emits actionable feedback without bundling `eslint`, `typescript-eslint`, or custom AST rules.
- **Fail closed on missing prerequisites**: Exits `2` with an explicit install hint when `eslint`, `typescript`, or configs are missing. **Never auto-installs packages.**
- **Distributed with the Skill via Git**: Zero-dependency ESM scripts live directly under `skills/js-quality-harness/scripts/`.

## 2. Quick start

```bash
# Run eslint + typecheck with human-readable summary
node .agents/skills/js-quality-harness/scripts/cli.mjs --repo . --format text

# Lint only changed/untracked JS/TS files vs HEAD
node .agents/skills/js-quality-harness/scripts/cli.mjs --repo . --checks eslint --changed --format text

# Default JSON output
node .agents/skills/js-quality-harness/scripts/cli.mjs --repo . --checks eslint,typecheck
```

## 3. Optional `quality-policy.json` (`version: 1`)

No policy file is required for standard repositories:
- `eslint` auto-detects repo config;
- `typecheck` defaults to `["-b"]` when `tsconfig.json` has `references`, otherwise `["-p", "tsconfig.json", "--noEmit"]`.

Pass `--policy <rel-path>` only to override defaults (`config`, `files`, `maxWarnings`, `scopes`, or read-only `baseline`). See [SKILL.md](../../skills/js-quality-harness/SKILL.md).

## 4. Exit codes and tests

- `0` (`pass`): All selected checks passed.
- `1` (`violation`): Fixable ESLint or TypeScript violations.
- `2` (`tool-error`): Missing dependency (`MISSING_DEPENDENCY`), config/baseline error, syntax error, or process/output failure.

Run the repository tests:

```bash
node --test scripts/check-js-quality-harness.test.mjs
```
