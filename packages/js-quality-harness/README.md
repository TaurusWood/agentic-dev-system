# JS Quality Harness

Private Phase 0 quality harness package.

- `.`: exports `runChecks(options)` returning a JSON v1 `RunReport` over a single immutable Git snapshot session (`worktree`, `index`, or explicit `commit` + `base`). Currently supports `typecheck` and `expressions` (`no-nested-ternary`, `harness/no-mixed-conditional`, `harness/no-conditional-object`).
- `./typecheck`: exports `checkTypes(context, policy, scopes)` for internal/unit usage.
- `src/cli.mjs`: CLI entrypoint (`--repo`, `--target`, `--base`, `--policy`, `--checks`, `--scopes`, `--prepare-dependencies`, `--format json`), emitting one JSON v1 `RunReport` to `stdout` and exiting `0` (pass), `1` (violation), or `2` (tool-error).
