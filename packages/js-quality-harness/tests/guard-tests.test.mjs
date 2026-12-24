import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { runGuardTests } from "../src/guard-tests/guard-tests.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Guard Test",
  GIT_AUTHOR_EMAIL: "guard@example.com",
  GIT_COMMITTER_NAME: "Guard Test",
  GIT_COMMITTER_EMAIL: "guard@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

async function withRepo(files, fn) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "guard-tests-repo-"));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(repoRoot, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, body);
    }
    git(repoRoot, "init", "-b", "main");
    git(repoRoot, "config", "user.name", "Guard Test");
    git(repoRoot, "config", "user.email", "guard@example.com");
    git(repoRoot, "add", "-A");
    git(repoRoot, "commit", "-m", "initial");
    return await fn(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

const BASE_FILES = {
  "quality-policy.json": JSON.stringify(
    {
      version: 1,
      typecheck: null,
      expressions: [],
      parameters: null,
      guardTests: {
        sutFiles: ["src/**/*.ts"],
        supportFiles: ["tests/**"],
      },
    },
    null,
    2
  ),
  "vitest.config.ts": [
    "export default {",
    "  test: {",
    "    setupFiles: ['tests/setup.ts'],",
    "  },",
    "};",
    "",
  ].join("\n"),
  "tests/setup.ts": "export const ready = true;\n",
  "tests/fixtures.ts": "export const quoteInput = { amount: 100 };\n",
  "src/quote.ts": "export function quote(n: number) { return n * 2; }\n",
  "tests/quote.rule.test.ts": [
    "import { quoteInput } from './fixtures.js';",
    "import { quote } from '../src/quote.js';",
    "export const ok = quote(quoteInput.amount) === 200;",
    "",
  ].join("\n"),
};

test("guard-tests allows SUT edits and new rule tests, and blocks frozen test/fixture/setup/policy mutations", async () => {
  await withRepo(BASE_FILES, async (repoRoot) => {
    // 1. Modifying SUT is allowed (stops traversal at SUT boundary)
    await writeFile(path.join(repoRoot, "src/quote.ts"), "export function quote(n: number) { return n * 3; }\n");
    const sutRes = await runGuardTests({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
    assert.equal(sutRes.outcome, "pass");
    assert.ok(sutRes.sutBoundaries.includes("src/quote.ts"));
    assert.ok(sutRes.frozenFiles.includes("tests/quote.rule.test.ts"));
    assert.ok(sutRes.frozenFiles.includes("tests/fixtures.ts"));
    assert.ok(sutRes.frozenFiles.includes("tests/setup.ts"));

    // 2. Adding a brand new *.rule.test.ts file (channel 1) is allowed
    await writeFile(path.join(repoRoot, "tests/extra.rule.test.ts"), "export const extra = true;\n");
    const addRes = await runGuardTests({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
    assert.equal(addRes.outcome, "pass");

    // 3. Modifying fixture imported by rule test is blocked
    await writeFile(path.join(repoRoot, "tests/fixtures.ts"), "export const quoteInput = { amount: 50 };\n");
    const fixRes = await runGuardTests({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
    assert.equal(fixRes.outcome, "violation");
    assert.ok(fixRes.diagnostics.some((d) => d.path === "tests/fixtures.ts" && d.code === "FROZEN_TEST_MODIFIED"));

    // 4. Modifying setupFiles target (no static import from test) is blocked
    git(repoRoot, "checkout", "--", "tests/fixtures.ts");
    await writeFile(path.join(repoRoot, "tests/setup.ts"), "export const ready = false;\n");
    const setupRes = await runGuardTests({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
    assert.equal(setupRes.outcome, "violation");
    assert.ok(setupRes.diagnostics.some((d) => d.path === "tests/setup.ts" && d.code === "FROZEN_TEST_MODIFIED"));

    // 5. Explicit allowFreezeBreak permits the update
    const breakRes = await runGuardTests({
      repoRoot,
      target: "worktree",
      policyPath: "quality-policy.json",
      allowFreezeBreak: true,
    });
    assert.equal(breakRes.outcome, "pass");

    // 6. Self-modifying guardTests policy in the same diff is blocked
    git(repoRoot, "checkout", "--", "tests/setup.ts");
    await writeFile(
      path.join(repoRoot, "quality-policy.json"),
      JSON.stringify(
        {
          version: 1,
          typecheck: null,
          expressions: [],
          parameters: null,
          guardTests: {
            sutFiles: ["src/**/*.ts", "tests/**"],
            supportFiles: [],
          },
        },
        null,
        2
      )
    );
    const selfModRes = await runGuardTests({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
    assert.equal(selfModRes.outcome, "violation");
    assert.ok(selfModRes.diagnostics.some((d) => d.rule === "guard-tests/policy-modified"));
  });
});

test("guard-tests fails closed with CONFIG_ERROR when vitest setupFiles uses a dynamic expression", async () => {
  await withRepo(
    {
      ...BASE_FILES,
      "vitest.config.ts": [
        "const dynamicPath = 'tests/setup.ts';",
        "export default { test: { setupFiles: [dynamicPath] } };",
        "",
      ].join("\n"),
    },
    async (repoRoot) => {
      const res = await runGuardTests({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
      assert.equal(res.outcome, "tool-error");
      assert.ok(res.diagnostics.some((d) => d.code === "CONFIG_ERROR"));
    }
  );
});
