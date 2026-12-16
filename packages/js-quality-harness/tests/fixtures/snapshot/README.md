# Snapshot Session Fixtures

Minimal single-importer consumer template (`pnpm@10.6.5`, `typescript@5.5.4`) for
`packages/js-quality-harness/tests/snapshot-session.test.mjs`.

Tests copy this template into disposable temporary Git repositories in `os.tmpdir()`
and never run checks against the workspace repository or external repositories.
