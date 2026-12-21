# Snapshot Session Fixtures

Minimal consumer template for `packages/js-quality-harness/tests/snapshot-session.test.mjs`.

Tests copy this template into disposable temporary Git repositories in `os.tmpdir()`,
copy the harness package's local `node_modules/typescript` into the temp consumer when
running `typecheck`, and never run checks against the workspace repository or external
repositories.
