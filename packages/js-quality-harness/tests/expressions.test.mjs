import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runChecks } from "../src/run-checks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const cliPath = path.join(packageRoot, "src", "cli.mjs");
const testTypescript = path.join(packageRoot, "node_modules/typescript");
const expressionTemplateRoot = path.join(here, "fixtures", "expressions", "base-repo");
const snapshotTemplateRoot = path.join(here, "fixtures", "snapshot");

const ALL_EXPRESSION_RULES = [
  "no-nested-ternary",
  "harness/no-mixed-conditional",
  "harness/no-conditional-object",
];

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Expressions Test",
  GIT_AUTHOR_EMAIL: "expressions-test@example.com",
  GIT_COMMITTER_NAME: "Expressions Test",
  GIT_COMMITTER_EMAIL: "expressions-test@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();
}

async function restorePermissionsTree(root) {
  let stats;
  try {
    stats = await lstat(root);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    await chmod(root, 0o755).catch(() => {});
    for (const entry of await readdir(root).catch(() => [])) {
      await restorePermissionsTree(path.join(root, entry));
    }
  }
}

async function withTempDir(prefix, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await restorePermissionsTree(dir);
    await rm(dir, { recursive: true, force: true });
  }
}

async function applyFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath);
    if (content === null) {
      await rm(absPath, { recursive: true, force: true });
    } else {
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, content);
    }
  }
}

function makeExpressionsPolicy(entries, overrides = {}) {
  return JSON.stringify(
    {
      version: 1,
      typecheck: overrides.typecheck ?? null,
      expressions: entries,
      parameters: overrides.parameters ?? null,
    },
    null,
    2
  );
}

function allRulesEntries(mode = "changed-expression", files = ["src/**/*.{js,jsx,mjs,cjs,ts,tsx}"], ignores = []) {
  return ALL_EXPRESSION_RULES.map((rule) => ({
    rule,
    mode,
    files,
    ignores,
  }));
}

async function withExpressionRepo(filesOrFn, maybeFn, options = {}) {
  const files = typeof filesOrFn === "function" ? {} : filesOrFn;
  const fn = typeof filesOrFn === "function" ? filesOrFn : maybeFn;
  const opts = typeof filesOrFn === "function" ? maybeFn || {} : options;
  const templateDir = opts.templateDir ?? expressionTemplateRoot;

  return withTempDir("t3-expressions-repo-", async (repoRoot) => {
    await cp(templateDir, repoRoot, { recursive: true });
    await applyFiles(repoRoot, files);
    git(repoRoot, "init", "-b", "main");
    git(repoRoot, "config", "user.name", "Expressions Test");
    git(repoRoot, "config", "user.email", "expressions-test@example.com");
    git(repoRoot, "add", "-A");
    git(repoRoot, "commit", "-m", "initial expressions fixture");
    const headSha = git(repoRoot, "rev-parse", "HEAD");
    return fn({ repoRoot, headSha });
  });
}

function runCliAsync(args, { cwd = packageRoot, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status, signal) => {
      resolve({ status, signal, stdout, stderr });
    });
  });
}

function parseCliJson(result) {
  assert.equal(result.signal, null, `CLI terminated by signal ${result.signal}; stderr=${result.stderr}`);
  const trimmed = result.stdout.trim();
  assert.ok(trimmed.startsWith("{") && trimmed.endsWith("}"), `CLI stdout must be a single JSON object, got: ${result.stdout}`);
  return JSON.parse(trimmed);
}

function defaultRunOptions(repoRoot, overrides = {}) {
  return {
    repoRoot,
    target: "worktree",
    policyPath: "quality-policy.json",
    checks: ["expressions"],
    scopes: ["all"],
    ...overrides,
  };
}

function defaultCliArgs(repoRoot, overrides = {}) {
  const args = [
    "--repo", repoRoot,
    "--target", overrides.target ?? "worktree",
    "--policy", overrides.policyPath ?? "quality-policy.json",
    "--checks", (overrides.checks ?? ["expressions"]).join(","),
    "--format", overrides.format ?? "json",
  ];
  if (overrides.base !== undefined) {
    args.push("--base", overrides.base);
  }
  if (overrides.scopes !== undefined) {
    args.push("--scopes", overrides.scopes.join(","));
  }
  return args;
}

async function copyConsumerTypescript(repoRoot) {
  const dest = path.join(repoRoot, "node_modules/typescript");
  await mkdir(path.dirname(dest), { recursive: true });
  await cp(testTypescript, dest, { recursive: true, dereference: true });
}

async function wrapTscForSessionLog(repoRoot, logPath) {
  const binPath = path.join(repoRoot, "node_modules/typescript/bin/tsc");
  await writeFile(
    binPath,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `const logPath = ${JSON.stringify(logPath)};`,
      'const tmp = process.env.TMPDIR;',
      'const entries = fs.readdirSync(tmp).filter((name) => name.startsWith("js-quality-harness-")).map((name) => {',
      '  const dir = path.join(tmp, name);',
      '  return { name, hasNodeModules: fs.existsSync(path.join(dir, "node_modules")) };',
      '});',
      'fs.appendFileSync(logPath, JSON.stringify({ entries }) + "\\n");',
      'require("../lib/tsc.js");',
      "",
    ].join("\n")
  );
  await chmod(binPath, 0o755);
}

function assertDiagnosticShape(diagnostic) {
  assert.deepEqual(
    Object.keys(diagnostic).sort(),
    ["code", "kind", "message", "metric", "path", "range", "rule", "scope"]
  );
  assert.ok(["violation", "tool-error"].includes(diagnostic.kind));
  assert.equal(typeof diagnostic.code, "string");
  assert.ok(diagnostic.code.length > 0);
  assert.equal(typeof diagnostic.message, "string");
  assert.ok(diagnostic.message.length > 0);
  if (diagnostic.range !== null) {
    assert.deepEqual(Object.keys(diagnostic.range).sort(), ["end", "start"]);
    assert.ok(Number.isInteger(diagnostic.range.start.line) && diagnostic.range.start.line >= 1);
    assert.ok(Number.isInteger(diagnostic.range.start.column) && diagnostic.range.start.column >= 1);
    assert.ok(Number.isInteger(diagnostic.range.end.line) && diagnostic.range.end.line >= diagnostic.range.start.line);
    assert.ok(Number.isInteger(diagnostic.range.end.column) && diagnostic.range.end.column >= 1);
    if (diagnostic.range.end.line === diagnostic.range.start.line) {
      assert.ok(diagnostic.range.end.column >= diagnostic.range.start.column);
    }
  }
}

function assertExpressionDiagnostic(diagnostic) {
  assertDiagnosticShape(diagnostic);
  assert.equal(diagnostic.kind, "violation");
  assert.equal(diagnostic.code, "RULE_VIOLATION");
  assert.ok(ALL_EXPRESSION_RULES.includes(diagnostic.rule), `unexpected rule: ${String(diagnostic.rule)}`);
  assert.equal(typeof diagnostic.path, "string");
  assert.ok(diagnostic.path.length > 0);
  assert.notEqual(diagnostic.range, null);
  assert.equal(diagnostic.scope, null);
  assert.equal(diagnostic.metric, null);
}

function assertRunReport(report, expectedOutcome, { expectSnapshot = true } = {}) {
  assert.deepEqual(
    Object.keys(report).sort(),
    ["checks", "diagnostics", "outcome", "schemaVersion", "snapshot", "tool"]
  );
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.outcome, expectedOutcome);
  assert.ok(Array.isArray(report.diagnostics));
  for (const diagnostic of report.diagnostics) {
    assertDiagnosticShape(diagnostic);
  }
  if (expectSnapshot) {
    assert.ok(report.snapshot !== null && typeof report.snapshot === "object");
    assert.deepEqual(
      Object.keys(report.snapshot).sort(),
      ["baseRevision", "policyHash", "targetIdentity"]
    );
    assert.match(report.snapshot.targetIdentity, /^[0-9a-f]{64}$/);
    assert.equal(typeof report.snapshot.policyHash, "string");
    assert.ok(report.snapshot.policyHash.length > 0);
  }
  assert.ok(Array.isArray(report.checks));
  for (const check of report.checks) {
    assert.deepEqual(
      Object.keys(check).sort(),
      ["baselineHits", "diagnostics", "executions", "filesExamined", "id", "outcome", "scopes"]
    );
    assert.ok(["pass", "violation", "tool-error"].includes(check.outcome));
    for (const diagnostic of check.diagnostics) {
      assertDiagnosticShape(diagnostic);
    }
  }
  const allDiagnostics = [
    ...report.diagnostics,
    ...report.checks.flatMap((check) => check.diagnostics),
  ];
  if (expectedOutcome === "pass") {
    assert.equal(allDiagnostics.length, 0);
  } else if (expectedOutcome === "violation") {
    assert.ok(allDiagnostics.some((d) => d.kind === "violation"));
    assert.ok(!allDiagnostics.some((d) => d.kind === "tool-error"));
  } else if (expectedOutcome === "tool-error") {
    assert.ok(allDiagnostics.some((d) => d.kind === "tool-error"));
  }
}

function findExpressionsCheck(report) {
  const check = report.checks.find((c) => c.id === "expressions");
  assert.ok(check, "expected expressions check in report.checks");
  assert.deepEqual(check.baselineHits, []);
  assert.deepEqual(check.scopes, []);
  assert.deepEqual(check.executions, []);
  return check;
}

test("T3-01 editing only the 3rd line of a multi-line ternary or logical expression reports the full outer range", async () => {
  await withExpressionRepo(
    {
      "src/multiline-ternary.ts": [
        "export const pick = (a: boolean, b: boolean) => a",
        '  ? "one"',
        '  : "two";',
        "",
      ].join("\n"),
      "src/multiline-mixed.ts": [
        "export const pickMixed = (a: boolean, b: string, c: string) => a",
        '  ? "one"',
        "  : b;",
        "",
      ].join("\n"),
      "src/multiline-logic.ts": [
        "export const pickLogic = (a: boolean, b: boolean) => a",
        "  &&",
        "  b;",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      // Edit ONLY line 3 in each file
      await applyFiles(repoRoot, {
        "src/multiline-ternary.ts": [
          "export const pick = (a: boolean, b: boolean) => a",
          '  ? "one"',
          '  : b ? "two" : "three";',
          "",
        ].join("\n"),
        "src/multiline-mixed.ts": [
          "export const pickMixed = (a: boolean, b: string, c: string) => a",
          '  ? "one"',
          "  : b || c;",
          "",
        ].join("\n"),
        "src/multiline-logic.ts": [
          "export const pickLogic = (a: boolean, b: boolean) => a",
          "  &&",
          '  (b ? "yes" : "no");',
          "",
        ].join("\n"),
      });

      const cliRes = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(cliRes.status, 1, cliRes.stderr);
      const report = parseCliJson(cliRes);
      assertRunReport(report, "violation");
      const check = findExpressionsCheck(report);
      assert.equal(check.outcome, "violation");
      assert.equal(check.filesExamined, 3);
      assert.equal(check.diagnostics.length, 3);
      for (const d of check.diagnostics) {
        assertExpressionDiagnostic(d);
      }

      const nested = check.diagnostics.find((d) => d.path === "src/multiline-ternary.ts");
      assert.ok(nested);
      assert.equal(nested.rule, "no-nested-ternary");
      assert.deepEqual(nested.range, {
        start: { line: 1, column: 49 },
        end: { line: 3, column: 24 },
      });

      const mixedCond = check.diagnostics.find((d) => d.path === "src/multiline-mixed.ts");
      assert.ok(mixedCond);
      assert.equal(mixedCond.rule, "harness/no-mixed-conditional");
      assert.deepEqual(mixedCond.range, {
        start: { line: 1, column: 64 },
        end: { line: 3, column: 11 },
      });

      const mixedLogic = check.diagnostics.find((d) => d.path === "src/multiline-logic.ts");
      assert.ok(mixedLogic);
      assert.equal(mixedLogic.rule, "harness/no-mixed-conditional");
      assert.equal(mixedLogic.range.start.line, 1);
      assert.equal(mixedLogic.range.start.column, 54);
      assert.equal(mixedLogic.range.end.line, 3);
      assert.ok(mixedLogic.range.end.column >= 20, `expected end column >= 20, got ${mixedLogic.range.end.column}`);
    }
  );
});

test("T3-02 distinguishes full-file vs changed-expression, ignores untouched/deleted/ignored files, handles zero-file globs and renames", async () => {
  await withExpressionRepo(
    {
      "src/untouched.ts": "export const legacy = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
      "src/clean.ts": "export const count = 1;\n",
      "src/deleted.ts": "export const gone = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
      "src/ignored/skip.ts": "export const ignored = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
      "src/rename-me.ts": "export const renamed = (a: boolean) => (a ? 1 : 2);\n",
      "quality-policy.json": makeExpressionsPolicy(
        allRulesEntries("changed-expression", ["src/**/*.ts"], ["src/ignored/**"])
      ),
    },
    async ({ repoRoot }) => {
      // Modify clean.ts cleanly, delete deleted.ts, rename rename-me.ts cleanly
      await applyFiles(repoRoot, {
        "src/clean.ts": "export const count = 2;\n",
        "src/deleted.ts": null,
        "src/ignored/skip.ts": "export const ignored = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 4;\n",
      });
      git(repoRoot, "mv", "src/rename-me.ts", "src/renamed-clean.ts");

      // changed-expression: untouched debt not flagged, deleted not flagged, ignored not examined
      const incCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(incCli.status, 0, incCli.stderr);
      const incReport = parseCliJson(incCli);
      assertRunReport(incReport, "pass");
      const incCheck = findExpressionsCheck(incReport);
      assert.equal(incCheck.outcome, "pass");
      assert.equal(incCheck.filesExamined, 2, "only clean.ts and renamed-clean.ts are changed matched after files");
      assert.deepEqual(incCheck.diagnostics, []);

      // full-file: catches untouched.ts, does not resurrect deleted.ts, still excludes ignored/skip.ts
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy(
          allRulesEntries("full-file", ["src/**/*.ts"], ["src/ignored/**"])
        ),
      });
      const fullCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(fullCli.status, 1, fullCli.stderr);
      const fullReport = parseCliJson(fullCli);
      assertRunReport(fullReport, "violation");
      const fullCheck = findExpressionsCheck(fullReport);
      assert.equal(fullCheck.outcome, "violation");
      assert.equal(fullCheck.filesExamined, 3, "untouched.ts, clean.ts, renamed-clean.ts");
      assert.equal(fullCheck.diagnostics.length, 1);
      assertExpressionDiagnostic(fullCheck.diagnostics[0]);
      assert.equal(fullCheck.diagnostics[0].path, "src/untouched.ts");
      assert.equal(fullCheck.diagnostics[0].rule, "no-nested-ternary");

      // Zero-file glob match passes with filesExamined: 0
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy(
          allRulesEntries("full-file", ["src/no-such-folder/**/*.ts"])
        ),
      });
      const zeroReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(zeroReport, "pass");
      const zeroCheck = findExpressionsCheck(zeroReport);
      assert.equal(zeroCheck.filesExamined, 0);
      assert.deepEqual(zeroCheck.diagnostics, []);

      // Renamed file that introduces a violation is caught in changed-expression mode
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy(
          allRulesEntries("changed-expression", ["src/**/*.ts"], ["src/ignored/**"])
        ),
        "src/renamed-clean.ts": "export const renamed = (a: boolean, b: boolean) => (a ? 1 : b ? 2 : 3);\n",
      });
      const renamedBadReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(renamedBadReport, "violation");
      const renamedBadCheck = findExpressionsCheck(renamedBadReport);
      assert.ok(renamedBadCheck.diagnostics.some((d) => d.path === "src/renamed-clean.ts" && d.rule === "no-nested-ternary"));
    }
  );
});

test("T3-03 catches violations formed by pure-deletion (+b,0 gap) hunks with zero added lines", async () => {
  await withExpressionRepo(
    {
      "src/pure-delete-interior.ts": [
        "export const pick = (a: boolean, b: boolean) =>",
        "  a",
        "    ? 1",
        "    :",
        "    0",
        "    ; const dead =",
        "    b ? 3 : 4;",
        "",
      ].join("\n"),
      "src/pure-delete-boundary.ts": [
        "export const pickLogic = (a: boolean, b: boolean) => (a ? 1 : 2)",
        "; const dead = false",
        "|| (b ? 3 : 4);",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      // Pure deletions only (zero added lines in git diff)
      await applyFiles(repoRoot, {
        "src/pure-delete-interior.ts": [
          "export const pick = (a: boolean, b: boolean) =>",
          "  a",
          "    ? 1",
          "    :",
          "    b ? 3 : 4;",
          "",
        ].join("\n"),
        "src/pure-delete-boundary.ts": [
          "export const pickLogic = (a: boolean, b: boolean) => (a ? 1 : 2)",
          "|| (b ? 3 : 4);",
          "",
        ].join("\n"),
      });

      // Confirm git diff actually contains pure deletion (+b,0) hunks with no added lines
      const diffInterior = git(repoRoot, "diff", "-U0", "--", "src/pure-delete-interior.ts");
      assert.match(diffInterior, /@@ -5,2 \+4,0 @@/);
      const diffBoundary = git(repoRoot, "diff", "-U0", "--", "src/pure-delete-boundary.ts");
      assert.match(diffBoundary, /@@ -2(?:,1)? \+1,0 @@/);

      const cliRes = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(cliRes.status, 1, cliRes.stderr);
      const report = parseCliJson(cliRes);
      assertRunReport(report, "violation");
      const check = findExpressionsCheck(report);
      assert.equal(check.filesExamined, 2);

      const interiorDiag = check.diagnostics.find((d) => d.path === "src/pure-delete-interior.ts");
      assert.ok(interiorDiag, "pure deletion inside expression must be flagged");
      assertExpressionDiagnostic(interiorDiag);
      assert.equal(interiorDiag.rule, "no-nested-ternary");

      const boundaryDiag = check.diagnostics.find((d) => d.path === "src/pure-delete-boundary.ts");
      assert.ok(boundaryDiag, "pure deletion at node boundary must be flagged");
      assertExpressionDiagnostic(boundaryDiag);
      assert.equal(boundaryDiag.rule, "harness/no-mixed-conditional");
    }
  );
});

test("T3-04 excludes unchanged shifted/comment-adjacent violations in changed-expression while flagging moved cut-paste violations", async () => {
  await withExpressionRepo(
    {
      "src/shifted-unchanged.ts": [
        "// header comment to remove",
        "",
        "export const header = 1;",
        "",
        "export const shifted =",
        "// comment right at start boundary",
        "true ? 1 : false ? 2 : 3",
        "// comment right at end boundary",
        ";",
        "",
      ].join("\n"),
      "src/cut-paste-moved.ts": [
        "export const first = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
        "export const middle = 100;",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      // Case 1: delete header comment, blank lines, and adjacent boundary comments + insert line before -> AST & unchanged tokens stay identical
      await applyFiles(repoRoot, {
        "src/shifted-unchanged.ts": [
          "export const header = 1;",
          "export const inserted = 2;",
          "export const shifted =",
          "true ? 1 : false ? 2 : 3",
          ";",
          "",
        ].join("\n"),
      });

      const unchangedReport = await runChecks(
        defaultRunOptions(repoRoot, {
          policyPath: "quality-policy.json",
        })
      );
      // Note: cut-paste-moved.ts is not changed yet, only shifted-unchanged.ts is changed
      assertRunReport(unchangedReport, "pass");
      const unchangedCheck = findExpressionsCheck(unchangedReport);
      assert.equal(unchangedCheck.filesExamined, 1);
      assert.deepEqual(unchangedCheck.diagnostics, []);

      // Confirm full-file still sees the old violation in shifted-unchanged.ts
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy(
          allRulesEntries("full-file", ["src/shifted-unchanged.ts"])
        ),
      });
      const fullShiftedReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(fullShiftedReport, "violation");
      assert.equal(findExpressionsCheck(fullShiftedReport).diagnostics[0].path, "src/shifted-unchanged.ts");

      // Case 2: real cut/paste (deleted from line 1, re-added on line 2) must still be flagged in changed-expression
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy(allRulesEntries("changed-expression")),
        "src/cut-paste-moved.ts": [
          "export const middle = 100;",
          "export const first = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
          "",
        ].join("\n"),
      });
      const movedReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(movedReport, "violation");
      const movedCheck = findExpressionsCheck(movedReport);
      assert.equal(movedCheck.diagnostics.length, 1);
      assertExpressionDiagnostic(movedCheck.diagnostics[0]);
      assert.equal(movedCheck.diagnostics[0].path, "src/cut-paste-moved.ts");
      assert.equal(movedCheck.diagnostics[0].rule, "no-nested-ternary");
      assert.equal(movedCheck.diagnostics[0].range.start.line, 2);
    }
  );
});

test("T3-05 flags newly added duplicate AST violations and enforces all three rules positive/negative cases including TS wrappers and JSX", async () => {
  await withExpressionRepo(
    {
      "src/duplicates.ts": "export const legacyDup = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
      "src/duplicates-before.ts": "export const legacyDup = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
    },
    async ({ repoRoot }) => {
      // Duplicate expression identical in AST added after AND before existing unchanged violation
      await applyFiles(repoRoot, {
        "src/duplicates.ts": [
          "export const legacyDup = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
          "export const addedDup = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
          "",
        ].join("\n"),
        "src/duplicates-before.ts": [
          "export const addedBefore = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
          "export const legacyDup = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
          "",
        ].join("\n"),
      });

      const dupReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(dupReport, "violation");
      const dupCheck = findExpressionsCheck(dupReport);
      assert.equal(dupCheck.diagnostics.length, 2);

      const afterDiag = dupCheck.diagnostics.find((d) => d.path === "src/duplicates.ts");
      assert.ok(afterDiag);
      assert.equal(afterDiag.range.start.line, 2);

      const beforeDiag = dupCheck.diagnostics.find((d) => d.path === "src/duplicates-before.ts");
      assert.ok(beforeDiag);
      assert.equal(beforeDiag.range.start.line, 1);

      // Positive cases across all 3 rules (including TS wrappers and TSX)
      await applyFiles(repoRoot, {
        "src/duplicates.ts": null,
        "src/duplicates-before.ts": null,
        "src/positives.ts": [
          "export function positives(a: boolean, b: boolean, c: boolean, k: string, obj: Record<string, number>, other: unknown) {",
          "  const nested = a ? 1 : b ? 2 : 3;",
          "  const mixedBranch = a ? (b || c) : false;",
          "  const mixedNullish = a ? 1 : (b ? 2 : 3);",
          "  const mixedNullishRight = a ? 1 : (c ? 2 : 3) || 4;",
          "  const mixedLogic = a && (b ? 1 : 2);",
          "  const mixedLogicLeft = (a ? 1 : 2) || b;",
          "  const tsAs = a ? ((b ? 1 : 2) as number) : 3;",
          "  const tsNonNull = a ? ((b ? 1 : 2)!) : 3;",
          "  const tsSatisfies = a ? ((b ? 1 : 2) satisfies number) : 3;",
          "  const tsAssertion = a ? (<number>(b ? 1 : 2)) : 3;",
          "  const tsNestedWrap = a ? (((b ? 1 : 2) as number)!) : 3;",
          "  const tsLogicWrap = a && ((b ? 1 : 2) satisfies number);",
          "  const objMulti = a ? { x: 1, y: 2 } : other;",
          "  const objSpread = a ? { ...obj } : other;",
          "  const objComputed = a ? { [k]: 1 } : other;",
          "  const objMethod = a ? { m() { return 1; } } : other;",
          "  const objGetter = a ? { get x() { return 1; } } : other;",
          "  const objSetter = a ? { set x(_v: number) {} } : other;",
          "  const objArrow = a ? { fn: () => 1 } : other;",
          "  const objFn = a ? { fn: function () { return 1; } } : other;",
          "  const objTsWrapped = a ? ({ fn: (() => 1) as () => number }) : other;",
          "  const objTsAlternate = a ? other : ({ x: 1, y: 2 } satisfies { x: number; y: number });",
          "  return [",
          "    nested, mixedBranch, mixedNullish, mixedNullishRight, mixedLogic, mixedLogicLeft,",
          "    tsAs, tsNonNull, tsSatisfies, tsAssertion, tsNestedWrap, tsLogicWrap,",
          "    objMulti, objSpread, objComputed, objMethod, objGetter, objSetter, objArrow, objFn,",
          "    objTsWrapped, objTsAlternate,",
          "  ];",
          "}",
          "",
        ].join("\n"),
        "src/positives.tsx": [
          "export function View({ a, b }: { a: boolean; b: boolean }) {",
          "  const box = a ? { k: 1, m: 2 } : null;",
          "  return <div title={a ? (b ? 'x' : 'y') : 'z'}>{box ? box.k : 0}</div>;",
          "}",
          "",
        ].join("\n"),
      });

      // Wait: line 4 of positives.ts above (`mixedNullishRight`) actually wrote `a ? 1 : (c ? 2 : 3) || 4;` which triggers BOTH outer ConditionalExpression (logical alternate) AND inner LogicalExpression (ternary left)! Let's keep that or replace line 4 with `const mixedAltNullish = a ? 1 : (b ?? 2);` so every line's diagnostic is crystal clear!
      await applyFiles(repoRoot, {
        "src/positives.ts": [
          "export function positives(a: boolean, b: boolean, c: boolean, k: string, obj: Record<string, number>, other: unknown) {",
          "  const nested = a ? 1 : b ? 2 : 3;",
          "  const mixedBranch = a ? (b || c) : false;",
          "  const mixedAltNullish = a ? 1 : (b ?? c);",
          "  const mixedLogic = a && (b ? 1 : 2);",
          "  const mixedLogicLeft = (a ? 1 : 2) || b;",
          "  const tsAs = a ? ((b ? 1 : 2) as number) : 3;",
          "  const tsNonNull = a ? ((b ? 1 : 2)!) : 3;",
          "  const tsSatisfies = a ? ((b ? 1 : 2) satisfies number) : 3;",
          "  const tsAssertion = a ? (<number>(b ? 1 : 2)) : 3;",
          "  const tsNestedWrap = a ? (((b ? 1 : 2) as number)!) : 3;",
          "  const tsLogicWrap = a && ((b ? 1 : 2) satisfies number);",
          "  const objMulti = a ? { x: 1, y: 2 } : other;",
          "  const objSpread = a ? { ...obj } : other;",
          "  const objComputed = a ? { [k]: 1 } : other;",
          "  const objMethod = a ? { m() { return 1; } } : other;",
          "  const objGetter = a ? { get x() { return 1; } } : other;",
          "  const objSetter = a ? { set x(_v: number) {} } : other;",
          "  const objArrow = a ? { fn: () => 1 } : other;",
          "  const objFn = a ? { fn: function () { return 1; } } : other;",
          "  const objTsWrapped = a ? ({ fn: (() => 1) as () => number }) : other;",
          "  const objTsAlternate = a ? other : ({ x: 1, y: 2 } satisfies { x: number; y: number });",
          "  return [",
          "    nested, mixedBranch, mixedAltNullish, mixedLogic, mixedLogicLeft,",
          "    tsAs, tsNonNull, tsSatisfies, tsAssertion, tsNestedWrap, tsLogicWrap,",
          "    objMulti, objSpread, objComputed, objMethod, objGetter, objSetter, objArrow, objFn,",
          "    objTsWrapped, objTsAlternate,",
          "  ];",
          "}",
          "",
        ].join("\n"),
      });

      const posReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(posReport, "violation");
      const posCheck = findExpressionsCheck(posReport);
      const tsDiags = posCheck.diagnostics.filter((d) => d.path === "src/positives.ts");
      const byLine = new Map(tsDiags.map((d) => [d.range.start.line, d.rule]));
      assert.equal(tsDiags.length, 21, `expected 21 diagnostics in positives.ts, got ${JSON.stringify(tsDiags)}`);
      assert.equal(byLine.get(2), "no-nested-ternary");
      for (const line of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
        assert.equal(byLine.get(line), "harness/no-mixed-conditional", `line ${line} rule mismatch`);
      }
      for (const line of [13, 14, 15, 16, 17, 18, 19, 20, 21, 22]) {
        assert.equal(byLine.get(line), "harness/no-conditional-object", `line ${line} rule mismatch`);
      }

      const tsxDiags = posCheck.diagnostics.filter((d) => d.path === "src/positives.tsx");
      assert.deepEqual(
        tsxDiags.map((d) => d.rule).sort(),
        ["harness/no-conditional-object", "no-nested-ternary"]
      );

      // Verify unwrapped nested ternary is NOT double-reported by harness/no-mixed-conditional
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy([
          { rule: "harness/no-mixed-conditional", mode: "full-file", files: ["src/unwrapped-nested.ts"], ignores: [] },
        ]),
        "src/unwrapped-nested.ts": "export const x = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
      });
      const sepReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(sepReport, "pass");

      // Negative (allowed) cases across all 3 rules
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy(allRulesEntries("full-file", ["src/negatives.ts", "src/negatives.tsx"])),
        "src/negatives.ts": [
          "export function negatives(",
          "  a: boolean,",
          "  b: boolean,",
          "  c: boolean,",
          "  namedObj: { x: number; y: number },",
          "  other: { x: number } | undefined,",
          "  items: number[]",
          ") {",
          "  const simpleTernary = a ? 1 : 2;",
          "  const booleanTest = a && (b || !c) ? 'yes' : 'no';",
          "  const chainedNullish = other ?? namedObj;",
          "  const simpleObj = a ? { x: 1 } : other;",
          "  const emptyObj = a ? {} : other;",
          "  const wrappedSimpleObj = a ? ({ x: 1 } as const) : ({} satisfies Record<string, number>);",
          "  const namedSelection = a ? namedObj : other;",
          "  const independentMap = a && items.map((v) => (v > 0 ? v : 0));",
          "  return [simpleTernary, booleanTest, chainedNullish, simpleObj, emptyObj, wrappedSimpleObj, namedSelection, independentMap];",
          "}",
          "",
        ].join("\n"),
        "src/negatives.tsx": [
          "export function View({ ok, label }: { ok: boolean; label: string }) {",
          "  return <span title={ok ? label : 'none'}>{ok ? { width: 10 }.width : 0}</span>;",
          "}",
          "",
        ].join("\n"),
      });
      const negReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(negReport, "pass");
      const negCheck = findExpressionsCheck(negReport);
      assert.equal(negCheck.filesExamined, 2);
      assert.deepEqual(negCheck.diagnostics, []);
    }
  );
});

test("T3-06 enforces partial staging isolation, policy validation, SYNTAX_ERROR without incremental filtering, and ignores inline eslint-disable", async () => {
  // 1. Partial staging: index vs worktree vs commit
  await withExpressionRepo(
    {
      "src/app.ts": "export const choose = (a: boolean) => (a ? 1 : 2);\n",
    },
    async ({ repoRoot, headSha }) => {
      // Case A: violation in index, clean in worktree
      await applyFiles(repoRoot, {
        "src/app.ts": "export const choose = (a: boolean, b: boolean) => (a ? 1 : b ? 2 : 3);\n",
      });
      git(repoRoot, "add", "src/app.ts");
      await applyFiles(repoRoot, {
        "src/app.ts": "export const choose = (a: boolean) => (a ? 10 : 20);\n",
      });

      const idxCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "index" }));
      assert.equal(idxCli.status, 1, idxCli.stderr);
      const idxReport = parseCliJson(idxCli);
      assertRunReport(idxReport, "violation");
      assert.equal(findExpressionsCheck(idxReport).diagnostics[0].rule, "no-nested-ternary");

      const wtCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }));
      assert.equal(wtCli.status, 0, wtCli.stderr);
      assertRunReport(parseCliJson(wtCli), "pass");

      // Case B: clean in index, violation in worktree; explicit commit target ignores both
      await applyFiles(repoRoot, {
        "src/app.ts": "export const choose = (a: boolean) => (a ? 10 : 20);\n",
      });
      git(repoRoot, "add", "src/app.ts");
      git(repoRoot, "commit", "-m", "clean second commit");
      const secondSha = git(repoRoot, "rev-parse", "HEAD");
      await applyFiles(repoRoot, {
        "src/app.ts": "export const choose = (a: boolean) => (a ? { x: 1, y: 2 } : null);\n",
      });

      const cleanIdxReport = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
      assertRunReport(cleanIdxReport, "pass");
      const dirtyWtReport = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
      assertRunReport(dirtyWtReport, "violation");
      assert.equal(findExpressionsCheck(dirtyWtReport).diagnostics[0].rule, "harness/no-conditional-object");

      const commitReport = await runChecks(defaultRunOptions(repoRoot, { target: secondSha, base: headSha }));
      assertRunReport(commitReport, "pass");
    }
  );

  // 2. Policy validation (invalid cases -> INVALID_POLICY / exit 2, deduplication, disjoint non-conflict)
  await withExpressionRepo(
    {
      "src/features/a.ts": "export const a = 1;\n",
      "src/legacy/b.ts": "export const b = 1;\n",
    },
    async ({ repoRoot }) => {
      const invalidPolicies = [
        ["empty expressions when selected", makeExpressionsPolicy([])],
        ["unknown rule id", makeExpressionsPolicy([{ rule: "max-params", mode: "full-file", files: ["src/**/*.ts"], ignores: [] }])],
        ["invalid mode", makeExpressionsPolicy([{ rule: "no-nested-ternary", mode: "changed-lines", files: ["src/**/*.ts"], ignores: [] }])],
        ["empty files array", makeExpressionsPolicy([{ rule: "no-nested-ternary", mode: "full-file", files: [], ignores: [] }])],
        [
          "conflicting modes for same rule on same matched file",
          makeExpressionsPolicy([
            { rule: "no-nested-ternary", mode: "full-file", files: ["src/**/*.ts"], ignores: [] },
            { rule: "no-nested-ternary", mode: "changed-expression", files: ["src/features/*.ts"], ignores: [] },
          ]),
        ],
      ];

      for (const [label, policyText] of invalidPolicies) {
        await applyFiles(repoRoot, { "quality-policy.json": policyText });
        const cliRes = await runCliAsync(defaultCliArgs(repoRoot));
        assert.equal(cliRes.status, 2, `${label}; stderr=${cliRes.stderr}`);
        const report = parseCliJson(cliRes);
        assertRunReport(report, "tool-error", { expectSnapshot: false });
        const allDiags = [...report.diagnostics, ...report.checks.flatMap((c) => c.diagnostics)];
        assert.ok(allDiags.some((d) => d.code === "INVALID_POLICY"), `${label}: expected INVALID_POLICY`);
      }

      // Disjoint actual matched files with different modes for the same rule -> allowed
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy([
          { rule: "no-nested-ternary", mode: "full-file", files: ["src/**/*.ts"], ignores: ["src/legacy/**"] },
          { rule: "no-nested-ternary", mode: "changed-expression", files: ["src/legacy/**/*.ts"], ignores: [] },
        ]),
      });
      const disjointReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(disjointReport, "pass");

      // Different rules on the same file with different modes -> allowed
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy([
          { rule: "no-nested-ternary", mode: "full-file", files: ["src/features/*.ts"], ignores: [] },
          { rule: "harness/no-mixed-conditional", mode: "changed-expression", files: ["src/features/*.ts"], ignores: [] },
        ]),
      });
      const diffRulesReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(diffRulesReport, "pass");

      // Duplicate identical rule+file+mode entries are deduplicated cleanly (no double diagnostic)
      await applyFiles(repoRoot, {
        "quality-policy.json": makeExpressionsPolicy([
          { rule: "no-nested-ternary", mode: "full-file", files: ["src/features/*.ts"], ignores: [] },
          { rule: "no-nested-ternary", mode: "full-file", files: ["src/features/*.ts"], ignores: [] },
          { rule: "no-nested-ternary", mode: "full-file", files: ["src/**/*.ts"], ignores: ["src/legacy/**"] },
        ]),
        "src/features/a.ts": "export const bad = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;\n",
      });
      const dedupReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(dedupReport, "violation");
      const dedupCheck = findExpressionsCheck(dedupReport);
      assert.equal(dedupCheck.diagnostics.length, 1);
      assert.equal(dedupCheck.filesExamined, 1);
    }
  );

  // 3. Syntax error -> SYNTAX_ERROR / exit 2 (never filtered out by changed-expression)
  await withExpressionRepo(
    {
      "src/broken-untouched-line.ts": [
        "export const broken = ;",
        "export const spacer1 = 1;",
        "export const spacer2 = 2;",
        "export const cleanTail = 3;",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      // Edit only line 4 cleanly in changed-expression mode; line 1 syntax error must still fail with SYNTAX_ERROR
      await applyFiles(repoRoot, {
        "src/broken-untouched-line.ts": [
          "export const broken = ;",
          "export const spacer1 = 1;",
          "export const spacer2 = 2;",
          "export const cleanTail = 4;",
          "",
        ].join("\n"),
      });

      const incSyntaxCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(incSyntaxCli.status, 2, incSyntaxCli.stderr);
      const incSyntaxReport = parseCliJson(incSyntaxCli);
      assertRunReport(incSyntaxReport, "tool-error");
      const incSyntaxCheck = findExpressionsCheck(incSyntaxReport);
      assert.equal(incSyntaxCheck.outcome, "tool-error");
      assert.ok(
        incSyntaxCheck.diagnostics.some((d) => d.kind === "tool-error" && d.code === "SYNTAX_ERROR" && d.path === "src/broken-untouched-line.ts")
      );
    }
  );

  // 4. Inline eslint-disable comments cannot suppress any of the 3 rules
  await withExpressionRepo(async ({ repoRoot }) => {
    await applyFiles(repoRoot, {
      "src/suppressed.ts": [
        "/* eslint-disable */",
        "/* eslint-disable no-nested-ternary, harness/no-mixed-conditional, harness/no-conditional-object, reio/no-mixed-conditional, reio/no-conditional-object */",
        "export function suppressed(a: boolean, b: boolean) {",
        "  // eslint-disable-next-line no-nested-ternary",
        "  const x = a ? 1 : b ? 2 : 3;",
        "  // eslint-disable-next-line harness/no-mixed-conditional, reio/no-mixed-conditional",
        "  const y = a && (b ? 1 : 2);",
        "  // eslint-disable-next-line harness/no-conditional-object, reio/no-conditional-object",
        "  const z = a ? { x: 1, y: 2 } : null;",
        "  return [x, y, z];",
        "}",
        "",
      ].join("\n"),
    });

    const supCli = await runCliAsync(defaultCliArgs(repoRoot));
    assert.equal(supCli.status, 1, supCli.stderr);
    const supReport = parseCliJson(supCli);
    assertRunReport(supReport, "violation");
    const supCheck = findExpressionsCheck(supReport);
    assert.deepEqual(
      supCheck.diagnostics.map((d) => d.rule).sort(),
      ["harness/no-conditional-object", "harness/no-mixed-conditional", "no-nested-ternary"]
    );
  });
});

test("T2-06 combined typecheck + expressions shares one snapshot, policyHash, session dir, and cleanup", async () => {
  await withExpressionRepo(
    {
      "quality-policy.json": JSON.stringify(
        {
          version: 1,
          typecheck: {
            baseline: null,
            timeoutMs: 60_000,
            scopes: {
              app: ["-p", "tsconfig.app.json"],
              test: ["-p", "tsconfig.test.json"],
            },
          },
          expressions: allRulesEntries("changed-expression", ["src/**/*.ts", "tests/**/*.ts"]),
          parameters: null,
        },
        null,
        2
      ),
    },
    async ({ repoRoot }) => {
      await copyConsumerTypescript(repoRoot);
      const beforeStatus = git(repoRoot, "status", "--porcelain");
      const beforePkg = await readFile(path.join(repoRoot, "package.json"));
      const beforeLock = await readFile(path.join(repoRoot, "pnpm-lock.yaml"));

      // 1. Clean combined pass + pass via CLI with isolated TMPDIR session observation
      let cleanReport;
      await withTempDir("t3-isolated-tmp-", async (rawTmp) => {
        const isolatedTmp = realpathSync(rawTmp);
        await withTempDir("t3-session-log-", async (logDir) => {
          const logPath = path.join(logDir, "session.log");
          await wrapTscForSessionLog(repoRoot, logPath);
          try {
            const cleanCli = await runCliAsync(
              defaultCliArgs(repoRoot, {
                checks: ["typecheck", "expressions"],
                scopes: ["app", "test"],
              }),
              { env: { TMPDIR: isolatedTmp } }
            );
            assert.equal(cleanCli.status, 0, cleanCli.stderr);
            assert.deepEqual(readdirSync(isolatedTmp), [], "session dir must be completely cleaned up");
            const records = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
            assert.equal(records.length, 2, "tsc must run once per scope");
            const seenSessionNames = new Set();
            for (const rec of records) {
              assert.equal(rec.entries.length, 1, "exactly one session dir must exist during run");
              assert.equal(rec.entries[0].hasNodeModules, false, "node_modules must not be mirrored into TMPDIR");
              seenSessionNames.add(rec.entries[0].name);
            }
            assert.equal(seenSessionNames.size, 1, "both scopes must share the same session dir");
            cleanReport = parseCliJson(cleanCli);
          } finally {
            const binPath = path.join(repoRoot, "node_modules/typescript/bin/tsc");
            await writeFile(binPath, "#!/usr/bin/env node\nrequire('../lib/tsc.js');\n");
            await chmod(binPath, 0o755);
          }
        });
      });

      assertRunReport(cleanReport, "pass");
      assert.deepEqual(cleanReport.checks.map((c) => c.id), ["typecheck", "expressions"]);
      assert.equal(cleanReport.checks[0].outcome, "pass");
      assert.equal(cleanReport.checks[0].filesExamined, null);
      assert.deepEqual(cleanReport.checks[0].scopes.map((s) => s.name), ["app", "test"]);
      assert.equal(cleanReport.checks[0].executions.length, 2);
      assert.equal(cleanReport.checks[1].outcome, "pass");
      assert.equal(cleanReport.checks[1].filesExamined, 0);

      // Single-check expression run on same snapshot must produce identical targetIdentity & policyHash
      const exprOnlyReport = await runChecks(defaultRunOptions(repoRoot, { checks: ["expressions"], scopes: ["all"] }));
      assertRunReport(exprOnlyReport, "pass");
      assert.equal(exprOnlyReport.snapshot.targetIdentity, cleanReport.snapshot.targetIdentity);
      assert.equal(exprOnlyReport.snapshot.policyHash, cleanReport.snapshot.policyHash);

      // 2. typecheck pass + expressions violation -> exit 1
      await applyFiles(repoRoot, {
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          "export const greeting: string = greet('world');",
          "export const badExpr = (a: boolean, b: boolean): number => (a ? 1 : b ? 2 : 3);",
          "",
        ].join("\n"),
      });
      const exprFailCli = await runCliAsync(
        defaultCliArgs(repoRoot, {
          checks: ["typecheck", "expressions"],
          scopes: ["app", "test"],
        })
      );
      assert.equal(exprFailCli.status, 1, exprFailCli.stderr);
      const exprFailReport = parseCliJson(exprFailCli);
      assertRunReport(exprFailReport, "violation");
      assert.equal(exprFailReport.checks[0].outcome, "pass");
      assert.equal(exprFailReport.checks[1].outcome, "violation");
      assert.equal(exprFailReport.checks[1].filesExamined, 1);
      assert.equal(exprFailReport.checks[1].diagnostics[0].rule, "no-nested-ternary");

      // 3. typecheck violation + expressions pass -> exit 1
      await applyFiles(repoRoot, {
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          "export const greeting: number = greet('world');",
          "",
        ].join("\n"),
      });
      const typeFailCli = await runCliAsync(
        defaultCliArgs(repoRoot, {
          checks: ["typecheck", "expressions"],
          scopes: ["app", "test"],
        })
      );
      assert.equal(typeFailCli.status, 1, typeFailCli.stderr);
      const typeFailReport = parseCliJson(typeFailCli);
      assertRunReport(typeFailReport, "violation");
      assert.equal(typeFailReport.checks[0].outcome, "violation");
      assert.ok(typeFailReport.checks[0].diagnostics.some((d) => d.code === "TS2322"));
      assert.equal(typeFailReport.checks[1].outcome, "pass");

      // 4. typecheck violation + expressions violation -> exit 1, check order preserved
      await applyFiles(repoRoot, {
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          "export const greeting: number = greet('world');",
          "export const badExpr = (a: boolean): { x: number; y: number } | null => (a ? { x: 1, y: 2 } : null);",
          "",
        ].join("\n"),
      });
      const bothFailReport = await runChecks(
        defaultRunOptions(repoRoot, {
          checks: ["expressions", "typecheck"],
          scopes: ["app", "test"],
        })
      );
      assertRunReport(bothFailReport, "violation");
      assert.deepEqual(bothFailReport.checks.map((c) => c.id), ["expressions", "typecheck"]);
      assert.equal(bothFailReport.checks[0].outcome, "violation");
      assert.equal(bothFailReport.checks[0].diagnostics[0].rule, "harness/no-conditional-object");
      assert.equal(bothFailReport.checks[1].outcome, "violation");
      assert.ok(bothFailReport.checks[1].diagnostics.some((d) => d.code === "TS2322"));

      // Original repoRoot artifacts & manifests untouched (noEmit: true)
      assert.equal(existsSync(path.join(repoRoot, ".cache")), false);
      assert.equal(existsSync(path.join(repoRoot, "dist")), false);
      assert.deepEqual(await readFile(path.join(repoRoot, "package.json")), beforePkg);
      assert.deepEqual(await readFile(path.join(repoRoot, "pnpm-lock.yaml")), beforeLock);
      assert.notEqual(git(repoRoot, "status", "--porcelain"), beforeStatus); // src/app.ts was modified by test case 4
    },
    { templateDir: snapshotTemplateRoot }
  );
});
