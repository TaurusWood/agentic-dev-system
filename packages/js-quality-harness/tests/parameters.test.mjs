import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { runChecks } from "../src/run-checks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const cliPath = path.join(packageRoot, "src", "cli.mjs");
const testTypescript = path.join(packageRoot, "node_modules/typescript");
const parametersFixtureRoot = path.join(here, "fixtures", "parameters");
const parametersTemplateRoot = path.join(parametersFixtureRoot, "base-repo");
const parityCasesPath = path.join(parametersFixtureRoot, "parity-cases.ts");
const snapshotTemplateRoot = path.join(here, "fixtures", "snapshot");

const VALID_MATCH_MODES = new Set([
  "stable-owner",
  "unchanged-span",
  "unique-structure",
  "new",
  "ambiguous",
]);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Parameters Test",
  GIT_AUTHOR_EMAIL: "parameters-test@example.com",
  GIT_COMMITTER_NAME: "Parameters Test",
  GIT_COMMITTER_EMAIL: "parameters-test@example.com",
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

function makeParametersPolicy(parametersConfig, overrides = {}) {
  return JSON.stringify(
    {
      version: 1,
      typecheck: overrides.typecheck ?? null,
      expressions: overrides.expressions ?? [],
      parameters: parametersConfig,
    },
    null,
    2
  );
}

async function withParametersRepo(filesOrFn, maybeFn, options = {}) {
  const files = typeof filesOrFn === "function" ? {} : filesOrFn;
  const fn = typeof filesOrFn === "function" ? filesOrFn : maybeFn;
  const opts = typeof filesOrFn === "function" ? maybeFn || {} : options;
  const templateDir = opts.templateDir ?? parametersTemplateRoot;

  return withTempDir("t4-parameters-repo-", async (repoRoot) => {
    await cp(templateDir, repoRoot, { recursive: true });
    await applyFiles(repoRoot, files);
    git(repoRoot, "init", "-b", "main");
    git(repoRoot, "config", "user.name", "Parameters Test");
    git(repoRoot, "config", "user.email", "parameters-test@example.com");
    git(repoRoot, "add", "-A");
    git(repoRoot, "commit", "-m", "initial parameters fixture");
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
    checks: ["parameters"],
    scopes: ["all"],
    ...overrides,
  };
}

function defaultCliArgs(repoRoot, overrides = {}) {
  const args = [
    "--repo", repoRoot,
    "--target", overrides.target ?? "worktree",
    "--policy", overrides.policyPath ?? "quality-policy.json",
    "--checks", (overrides.checks ?? ["parameters"]).join(","),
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

function assertRangeShape(range, label = "range") {
  assert.ok(range !== null && typeof range === "object", `${label} must be an object`);
  assert.deepEqual(Object.keys(range).sort(), ["end", "start"]);
  assert.ok(Number.isInteger(range.start.line) && range.start.line >= 1, `${label}.start.line must be >= 1`);
  assert.ok(Number.isInteger(range.start.column) && range.start.column >= 1, `${label}.start.column must be >= 1`);
  assert.ok(Number.isInteger(range.end.line) && range.end.line >= range.start.line, `${label}.end.line must be >= start.line`);
  assert.ok(Number.isInteger(range.end.column) && range.end.column >= 1, `${label}.end.column must be >= 1`);
  if (range.end.line === range.start.line) {
    assert.ok(range.end.column >= range.start.column, `${label}.end.column must be >= start.column on single line`);
  }
}

function assertMetricShape(metric) {
  assert.ok(metric !== null && typeof metric === "object", "metric must be an object");
  assert.deepEqual(
    Object.keys(metric).sort(),
    ["after", "before", "candidates", "limit", "match"]
  );
  assert.ok(
    metric.before === null || (Number.isInteger(metric.before) && metric.before >= 0),
    `metric.before must be null or non-negative integer, got ${String(metric.before)}`
  );
  assert.ok(Number.isInteger(metric.after) && metric.after >= 0);
  assert.ok(Number.isInteger(metric.limit) && metric.limit >= 0);
  assert.ok(VALID_MATCH_MODES.has(metric.match), `unexpected metric.match: ${String(metric.match)}`);
  assert.ok(Array.isArray(metric.candidates));
  for (const candidate of metric.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), ["count", "path", "range"]);
    assert.equal(typeof candidate.path, "string");
    assert.ok(candidate.path.length > 0);
    assertRangeShape(candidate.range, "metric.candidate.range");
    assert.ok(Number.isInteger(candidate.count) && candidate.count >= 0);
  }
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
    assertRangeShape(diagnostic.range, "diagnostic.range");
  }
  if (diagnostic.metric !== null) {
    assertMetricShape(diagnostic.metric);
  }
}

function assertParameterViolation(diagnostic) {
  assertDiagnosticShape(diagnostic);
  assert.equal(diagnostic.kind, "violation");
  assert.equal(diagnostic.code, "RULE_VIOLATION");
  assert.equal(diagnostic.rule, "max-params");
  assert.equal(typeof diagnostic.path, "string");
  assert.ok(diagnostic.path.length > 0);
  assert.notEqual(diagnostic.range, null);
  assert.equal(diagnostic.scope, null);
  assert.notEqual(diagnostic.metric, null);
  assert.ok(diagnostic.metric.after > diagnostic.metric.limit);
}

function assertIncomparableDiagnostic(diagnostic) {
  assertDiagnosticShape(diagnostic);
  assert.equal(diagnostic.kind, "tool-error");
  assert.equal(diagnostic.code, "INCOMPARABLE");
  assert.ok(
    diagnostic.rule === null || diagnostic.rule === "max-params",
    `INCOMPARABLE rule must be null or 'max-params', got ${String(diagnostic.rule)}`
  );
  assert.equal(typeof diagnostic.path, "string");
  assert.ok(diagnostic.path.length > 0);
  assert.notEqual(diagnostic.range, null);
  assert.equal(diagnostic.scope, null);
  assert.notEqual(diagnostic.metric, null);
  assert.equal(diagnostic.metric.before, null);
  assert.equal(diagnostic.metric.match, "ambiguous");
  assert.ok(diagnostic.metric.after > diagnostic.metric.limit);
  assert.ok(diagnostic.metric.candidates.length >= 1, "INCOMPARABLE must list candidate functions");
  assert.ok(
    diagnostic.metric.candidates.some((c) => diagnostic.metric.after <= c.count),
    "INCOMPARABLE must include at least one candidate with after <= candidate.count"
  );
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

function findParametersCheck(report) {
  const check = report.checks.find((c) => c.id === "parameters");
  assert.ok(check, "expected parameters check in report.checks");
  assert.deepEqual(check.baselineHits, []);
  assert.deepEqual(check.scopes, []);
  assert.deepEqual(check.executions, []);
  assert.ok(Number.isInteger(check.filesExamined) && check.filesExamined >= 0);
  return check;
}

function runEslintMaxParamsOracle(relPath, code, limit = 4) {
  const linter = new Linter({ configType: "flat", cwd: "/oracle-virtual-root" });
  const messages = linter.verify(
    code,
    [
      {
        files: [() => true],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: {
            ecmaVersion: "latest",
            sourceType: "module",
            ecmaFeatures: { jsx: true },
          },
        },
        linterOptions: {
          noInlineConfig: true,
          reportUnusedDisableDirectives: "off",
        },
        rules: {
          "max-params": ["error", { max: limit, countThis: "except-void" }],
        },
      },
    ],
    relPath
  );
  return messages.map((msg) => {
    const match = /\((\d+)\)\.\s*Maximum allowed is \d+\./.exec(msg.message);
    assert.ok(match, `unexpected ESLint max-params message: ${msg.message}`);
    return {
      rule: msg.ruleId,
      count: Number(match[1]),
      range: {
        start: { line: msg.line, column: msg.column },
        end: { line: msg.endLine ?? msg.line, column: msg.endColumn ?? msg.column },
      },
      message: msg.message,
    };
  });
}

function posCompare(a, b) {
  return a.line - b.line || a.column - b.column;
}

function rangeContains(outer, inner) {
  return posCompare(outer.start, inner.start) <= 0 && posCompare(inner.end, outer.end) <= 0;
}

test("T4-01 limit=4 blocks new 5-param functions and functions growing 4->5 or 5->6", async () => {
  await withParametersRepo(
    {
      "src/cases.ts": [
        "export function growFromFour(a: number, b: number, c: number, d: number) {",
        "  return a + b + c + d;",
        "}",
        "",
        "export function growFromFive(a: number, b: number, c: number, d: number, e: number) {",
        "  return a + b + c + d + e;",
        "}",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/cases.ts": [
          "export function growFromFour(a: number, b: number, c: number, d: number, e: number) {",
          "  return a + b + c + d + e;",
          "}",
          "",
          "export function growFromFive(a: number, b: number, c: number, d: number, e: number, f: number) {",
          "  return a + b + c + d + e + f;",
          "}",
          "",
          "export function brandNewFive(a: number, b: number, c: number, d: number, e: number) {",
          "  return a + b + c + d + e;",
          "}",
          "",
        ].join("\n"),
      });

      const cliRes = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(cliRes.status, 1, cliRes.stderr);
      const report = parseCliJson(cliRes);
      assertRunReport(report, "violation");
      const check = findParametersCheck(report);
      assert.equal(check.outcome, "violation");
      assert.equal(check.filesExamined, 1);
      assert.equal(check.diagnostics.length, 3);
      for (const diag of check.diagnostics) {
        assertParameterViolation(diag);
        assert.equal(diag.path, "src/cases.ts");
      }

      const dFour = check.diagnostics.find((d) => d.range.start.line >= 1 && d.range.start.line <= 3);
      assert.ok(dFour);
      assert.equal(dFour.metric.before, 4);
      assert.equal(dFour.metric.after, 5);
      assert.equal(dFour.metric.limit, 4);

      const dFive = check.diagnostics.find((d) => d.range.start.line >= 5 && d.range.start.line <= 7);
      assert.ok(dFive);
      assert.equal(dFive.metric.before, 5);
      assert.equal(dFive.metric.after, 6);
      assert.equal(dFive.metric.limit, 4);

      const dNew = check.diagnostics.find((d) => d.range.start.line >= 9 && d.range.start.line <= 11);
      assert.ok(dNew);
      assert.equal(dNew.metric.before, null);
      assert.equal(dNew.metric.after, 5);
      assert.equal(dNew.metric.limit, 4);
      assert.equal(dNew.metric.match, "new");
    }
  );
});

test("T4-02 passes 3->4, 5->5, 6->5, and untouched >4-param functions", async () => {
  await withParametersRepo(
    {
      "src/untouched.ts": [
        "export function legacySix(a: number, b: number, c: number, d: number, e: number, f: number) {",
        "  return a + b + c + d + e + f;",
        "}",
        "",
      ].join("\n"),
      "src/edited.ts": [
        "export function legacyUntouchedFive(a: number, b: number, c: number, d: number, e: number) {",
        "  return a + b + c + d + e;",
        "}",
        "",
        "export function growToLimit(a: number, b: number, c: number) {",
        "  return a + b + c;",
        "}",
        "",
        "export function keepFive(a: number, b: number, c: number, d: number, e: number) {",
        "  return a + b + c + d + e;",
        "}",
        "",
        "export function shrinkSixToFive(a: number, b: number, c: number, d: number, e: number, f: number) {",
        "  return a + b + c + d + e + f;",
        "}",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/edited.ts": [
          "export function legacyUntouchedFive(a: number, b: number, c: number, d: number, e: number) {",
          "  return a + b + c + d + e;",
          "}",
          "",
          "export function growToLimit(a: number, b: number, c: number, d: number) {",
          "  return a + b + c + d;",
          "}",
          "",
          "export function keepFive(a: number, b: number, c: number, d: number, e: number) {",
          "  const sum = a + b + c + d + e;",
          "  return sum;",
          "}",
          "",
          "export function shrinkSixToFive(a: number, b: number, c: number, d: number, e: number) {",
          "  return a + b + c + d + e;",
          "}",
          "",
        ].join("\n"),
      });

      const cliRes = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(cliRes.status, 0, cliRes.stderr);
      const report = parseCliJson(cliRes);
      assertRunReport(report, "pass");
      const check = findParametersCheck(report);
      assert.equal(check.outcome, "pass");
      assert.equal(check.filesExamined, 1);
      assert.deepEqual(check.diagnostics, []);
    }
  );
});

test("T4-03 blocks adding a 5th tail parameter even when another function in the same file improves 6->4", async () => {
  await withParametersRepo(
    {
      "src/mixed.ts": [
        "export function improvedSixToFour(a: number, b: number, c: number, d: number, e: number, f: number) {",
        "  return a + b + c + d + e + f;",
        "}",
        "",
        "export function expandedFourToFive(a: number, b: number, c: number, d: number) {",
        "  return a + b + c + d;",
        "}",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/mixed.ts": [
          "export function improvedSixToFour(a: number, b: number, c: number) {",
          "  return a + b + c;",
          "}",
          "",
          "export function expandedFourToFive(a: number, b: number, c: number, d: number, e: number) {",
          "  return a + b + c + d + e;",
          "}",
          "",
        ].join("\n"),
      });

      const cliRes = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(cliRes.status, 1, cliRes.stderr);
      const report = parseCliJson(cliRes);
      assertRunReport(report, "violation");
      const check = findParametersCheck(report);
      assert.equal(check.diagnostics.length, 1);
      const diag = check.diagnostics[0];
      assertParameterViolation(diag);
      assert.equal(diag.path, "src/mixed.ts");
      assert.ok(diag.range.start.line >= 5 && diag.range.start.line <= 7);
      assert.equal(diag.metric.before, 4);
      assert.equal(diag.metric.after, 5);
      assert.equal(diag.metric.limit, 4);
    }
  );
});

test("T4-04 pairs across git mv renames, unique function renames/moves, and line-number shifts without pairing by line number", async () => {
  // 1. Git file rename (`git mv`): stayFive (5->5) passes, growSix (5->6) violates with before=5, after=6
  await withParametersRepo(
    {
      "src/legacy-module.ts": [
        "export const c1 = 1;",
        "export const c2 = 2;",
        "export const c3 = 3;",
        "export const c4 = 4;",
        "export const c5 = 5;",
        "export const c6 = 6;",
        "export const c7 = 7;",
        "export const c8 = 8;",
        "",
        "export function stayFive(a: number, b: number, c: number, d: number, e: number) {",
        "  return a + b + c + d + e;",
        "}",
        "",
        "export function growSix(a: number, b: number, c: number, d: number, e: number) {",
        "  return a * 2 + b + c + d + e;",
        "}",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      git(repoRoot, "mv", "src/legacy-module.ts", "src/renamed-module.ts");
      await applyFiles(repoRoot, {
        "src/renamed-module.ts": [
          "export const c1 = 1;",
          "export const c2 = 2;",
          "export const c3 = 3;",
          "export const c4 = 4;",
          "export const c5 = 5;",
          "export const c6 = 6;",
          "export const c7 = 7;",
          "export const c8 = 8;",
          "",
          "export function stayFive(a: number, b: number, c: number, d: number, e: number) {",
          "  const total = a + b + c + d + e;",
          "  return total;",
          "}",
          "",
          "export function growSix(a: number, b: number, c: number, d: number, e: number, f: number) {",
          "  return a * 2 + b + c + d + e + f;",
          "}",
          "",
        ].join("\n"),
      });

      const renameCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(renameCli.status, 1, renameCli.stderr);
      const renameReport = parseCliJson(renameCli);
      assertRunReport(renameReport, "violation");
      const renameCheck = findParametersCheck(renameReport);
      assert.equal(renameCheck.diagnostics.length, 1);
      const diag = renameCheck.diagnostics[0];
      assertParameterViolation(diag);
      assert.equal(diag.path, "src/renamed-module.ts");
      assert.equal(diag.metric.before, 5);
      assert.equal(diag.metric.after, 6);
      assert.equal(diag.metric.match, "stable-owner");
    }
  );

  // 2. Unique function rename + move within same file (5->5) passes via unique-structure,
  //    AND bidirectional line-number swaps prove pairing is NOT by line number,
  //    AND preceding insertions/deletions + deleted comments shift an unchanged 5-param callback cleanly.
  await withParametersRepo(
    {
      "src/rename-and-shift.ts": [
        "// header comment to remove",
        "",
        "export function oldUniqueFive(a: number, b: number, c: number, d: number, e: number) {",
        "  return a * 10 + b * 20 + c * 30 + d * 40 + e;",
        "}",
        "",
        "// adjacent comment to remove",
        "export const shiftedCallback = [1].map((a: number, b: number, c: number, d: number, e: number) => a + b + c + d + e);",
        "",
      ].join("\n"),
      "src/swap-pass.ts": [
        "export function decoyTwo(x: number, y: number) { return x + y; }",
        "export function stableFive(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/rename-and-shift.ts": [
          "export const insertedOne = 1;",
          "export const insertedTwo = 2;",
          "export const insertedThree = 3;",
          "export const shiftedCallback = [1].map((a: number, b: number, c: number, d: number, e: number) => a + b + c + d + e);",
          "export function renamedUniqueFive(a: number, b: number, c: number, d: number, e: number) {",
          "  return a * 10 + b * 20 + c * 30 + d * 40 + e;",
          "}",
          "",
        ].join("\n"),
        "src/swap-pass.ts": [
          "export function stableFive(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e + 1; }",
          "export function decoyTwo(x: number, y: number) { return x + y; }",
          "",
        ].join("\n"),
      });

      const passCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(passCli.status, 0, passCli.stderr);
      const passReport = parseCliJson(passCli);
      assertRunReport(passReport, "pass");
      assert.equal(findParametersCheck(passReport).filesExamined, 2);
    }
  );

  // 3. Reverse swap: 5-param targetFn moves onto 7-param decoySeven's old line and grows to 6 -> must VIOLATE (before=5, after=6)
  await withParametersRepo(
    {
      "src/swap-fail.ts": [
        "export function targetFn(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
        "export function decoySeven(p1: number, p2: number, p3: number, p4: number, p5: number, p6: number, p7: number) { return p1 + p2 + p3 + p4 + p5 + p6 + p7; }",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/swap-fail.ts": [
          "export function decoySeven(p1: number, p2: number, p3: number, p4: number, p5: number, p6: number, p7: number) { return p1 + p2 + p3 + p4 + p5 + p6 + p7; }",
          "export function targetFn(a: number, b: number, c: number, d: number, e: number, f: number) { return a + b + c + d + e + f; }",
          "",
        ].join("\n"),
      });

      const failCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(failCli.status, 1, failCli.stderr);
      const failReport = parseCliJson(failCli);
      assertRunReport(failReport, "violation");
      const check = findParametersCheck(failReport);
      assert.equal(check.diagnostics.length, 1);
      const diag = check.diagnostics[0];
      assertParameterViolation(diag);
      assert.equal(diag.metric.before, 5);
      assert.equal(diag.metric.after, 6);
      assert.equal(diag.metric.match, "stable-owner");
    }
  );
});

test("T4-05 excludes untouched duplicate callbacks, flags delete-2+add-5 as violation, and reports delete-6+add-ambiguous-5 as INCOMPARABLE", async () => {
  // 1. Untouched duplicate 5-param callbacks do NOT enter ambiguity when an unrelated line changes
  await withParametersRepo(
    {
      "src/untouched-callbacks.ts": [
        "export const cb1 = [1].map((a: number, b: number, c: number, d: number, e: number) => a + b + c + d + e);",
        "export const cb2 = [2].map((a: number, b: number, c: number, d: number, e: number) => a + b + c + d + e);",
        "export function helper(x: number) { return x; }",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/untouched-callbacks.ts": [
          "export const cb1 = [1].map((a: number, b: number, c: number, d: number, e: number) => a + b + c + d + e);",
          "export const cb2 = [2].map((a: number, b: number, c: number, d: number, e: number) => a + b + c + d + e);",
          "export function helper(x: number) { return x + 1; }",
          "",
        ].join("\n"),
      });

      const cbReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(cbReport, "pass");
      assert.equal(findParametersCheck(cbReport).filesExamined, 1);
    }
  );

  // 2. Delete 2-param function + add 5-param function (different name/body, same AST node type) -> all candidates < 5 -> violation / exit 1
  await withParametersRepo(
    {
      "src/del2-add5.ts": [
        "export function oldTwo(x: number, y: number) {",
        "  return x + y;",
        "}",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/del2-add5.ts": [
          "export function freshFive(a: number, b: number, c: number, d: number, e: number) {",
          "  return a * b + c - d + e;",
          "}",
          "",
        ].join("\n"),
      });

      const del2Cli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(del2Cli.status, 1, del2Cli.stderr);
      const del2Report = parseCliJson(del2Cli);
      assertRunReport(del2Report, "violation");
      const check = findParametersCheck(del2Report);
      assert.equal(check.diagnostics.length, 1);
      const diag = check.diagnostics[0];
      assertParameterViolation(diag);
      assert.equal(diag.metric.before, null);
      assert.equal(diag.metric.after, 5);
      assert.equal(diag.metric.limit, 4);
      assert.ok(["ambiguous", "new"].includes(diag.metric.match));
      if (diag.metric.match === "ambiguous") {
        assert.ok(diag.metric.candidates.length >= 1);
        assert.ok(diag.metric.candidates.every((c) => c.count < 5));
      }
    }
  );

  // 3. Delete 6-param function + add ambiguous 5-param function -> INCOMPARABLE / exit 2 with candidates
  await withParametersRepo(
    {
      "src/del6-add5.ts": [
        "export function legacySix(a: number, b: number, c: number, d: number, e: number, f: number) {",
        "  return a + b + c + d + e + f;",
        "}",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/del6-add5.ts": [
          "export function replacementFive(p: number, q: number, r: number, s: number, t: number) {",
          "  return p * q - r + s * t;",
          "}",
          "",
        ].join("\n"),
      });

      const del6Cli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(del6Cli.status, 2, del6Cli.stderr);
      const del6Report = parseCliJson(del6Cli);
      assertRunReport(del6Report, "tool-error");
      const check = findParametersCheck(del6Report);
      assert.equal(check.outcome, "tool-error");
      assert.equal(check.diagnostics.length, 1);
      const diag = check.diagnostics[0];
      assertIncomparableDiagnostic(diag);
      assert.equal(diag.path, "src/del6-add5.ts");
      assert.equal(diag.metric.after, 5);
      assert.equal(diag.metric.limit, 4);
      assert.equal(diag.metric.candidates.length, 1);
      assert.equal(diag.metric.candidates[0].path, "src/del6-add5.ts");
      assert.equal(diag.metric.candidates[0].count, 6);
      assert.equal(diag.metric.candidates[0].range.start.line, 1);
    }
  );

  // 4. Candidate set is scoped to the SAME AST node type: deleting a 6-param FunctionDeclaration
  //    while adding a 5-param ArrowFunctionExpression leaves ArrowFunctionExpression candidates empty -> new / violation (exit 1)
  await withParametersRepo(
    {
      "src/diff-node-type.ts": [
        "export function removedDeclSix(a: number, b: number, c: number, d: number, e: number, f: number) {",
        "  return a + b + c + d + e + f;",
        "}",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/diff-node-type.ts": [
          "export const addedArrowFive = (p: number, q: number, r: number, s: number, t: number) => p * q + r - s + t;",
          "",
        ].join("\n"),
      });

      const diffTypeCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(diffTypeCli.status, 1, diffTypeCli.stderr);
      const diffTypeReport = parseCliJson(diffTypeCli);
      assertRunReport(diffTypeReport, "violation");
      const diag = findParametersCheck(diffTypeReport).diagnostics[0];
      assertParameterViolation(diag);
      assert.equal(diag.metric.before, null);
      assert.equal(diag.metric.after, 5);
      assert.equal(diag.metric.match, "new");
      assert.deepEqual(diag.metric.candidates, []);
    }
  );
});

test("T4-06 matches ESLint 10.13.0 max-params (countThis: except-void), avoids blind overload unique-pairing, and ignores inline eslint-disable", async () => {
  const parityCode = await readFile(parityCasesPath, "utf8");
  const expectedOracle = runEslintMaxParamsOracle("src/parity-cases.ts", parityCode, 4);
  assert.equal(expectedOracle.length, 11, "expected 11 ESLint max-params violations on parity-cases.ts");

  await withParametersRepo(async ({ repoRoot }) => {
    await applyFiles(repoRoot, {
      "src/parity-cases.ts": parityCode,
    });

    const parityCli = await runCliAsync(defaultCliArgs(repoRoot));
    assert.equal(parityCli.status, 1, parityCli.stderr);
    const parityReport = parseCliJson(parityCli);
    assertRunReport(parityReport, "violation");
    const parityCheck = findParametersCheck(parityReport);
    assert.equal(parityCheck.diagnostics.length, expectedOracle.length);

    const remainingOracle = [...expectedOracle];
    for (const diag of parityCheck.diagnostics) {
      assertParameterViolation(diag);
      assert.equal(diag.path, "src/parity-cases.ts");
      assert.equal(diag.metric.before, null);
      assert.equal(diag.metric.match, "new");
      assert.equal(diag.metric.limit, 4);
      const matchIndex = remainingOracle.findIndex(
        (oracle) => oracle.count === diag.metric.after && rangeContains(diag.range, oracle.range)
      );
      assert.notEqual(
        matchIndex,
        -1,
        `harness diagnostic ${JSON.stringify(diag)} did not match any ESLint oracle hit`
      );
      remainingOracle.splice(matchIndex, 1);
    }
    assert.equal(remainingOracle.length, 0);
  });

  // Overloaded TSDeclareFunction declarations with same name must NOT be blindly forced into unique pairing
  await withParametersRepo(
    {
      "src/overloads.ts": [
        "export function compute(a: number, b: number, c: number, d: number, e: number): number;",
        "export function compute(a: string, b: string, c: string, d: string, e: string, f: string): string;",
        "export function compute(...args: unknown[]): unknown { return args[0]; }",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/overloads.ts": [
          "export function compute(a: number, b: number, c: number, d: number, e: number): number;",
          "export function compute(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean): boolean;",
          "export function compute(...args: unknown[]): unknown { return args[0]; }",
          "",
        ].join("\n"),
      });

      const overloadCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(overloadCli.status, 2, overloadCli.stderr);
      const overloadReport = parseCliJson(overloadCli);
      assertRunReport(overloadReport, "tool-error");
      const diag = findParametersCheck(overloadReport).diagnostics[0];
      assertIncomparableDiagnostic(diag);
      assert.equal(diag.metric.after, 5);
      assert.equal(diag.metric.candidates.length, 1);
      assert.equal(diag.metric.candidates[0].count, 6);
    }
  );

  // Inline eslint-disable comments cannot suppress max-params
  await withParametersRepo(async ({ repoRoot }) => {
    await applyFiles(repoRoot, {
      "src/suppressed.ts": [
        "/* eslint-disable */",
        "/* eslint-disable max-params */",
        "// eslint-disable-next-line max-params",
        "export function suppressedFn(a: number, b: number, c: number, d: number, e: number) {",
        "  return a + b + c + d + e;",
        "}",
        "",
      ].join("\n"),
    });

    const supCli = await runCliAsync(defaultCliArgs(repoRoot));
    assert.equal(supCli.status, 1, supCli.stderr);
    const supReport = parseCliJson(supCli);
    assertRunReport(supReport, "violation");
    const supCheck = findParametersCheck(supReport);
    assert.equal(supCheck.diagnostics.length, 1);
    assertParameterViolation(supCheck.diagnostics[0]);
    assert.equal(supCheck.diagnostics[0].metric.after, 5);
  });
});

test("T4-07 handles rename+body change, duplicate structures, cross-file moves, policy errors, limit=0, zero-files, SYNTAX_ERROR, and partial staging", async () => {
  // 1. Rename + body change (structure changed AND binding name changed) falls back to candidate comparison
  await withParametersRepo(
    {
      "src/r6.ts": "export function oldSix(a: number, b: number, c: number, d: number, e: number, f: number) { return a + b + c + d + e + f; }\n",
      "src/r2.ts": "export function oldTwo(a: number, b: number) { return a + b; }\n",
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/r6.ts": "export function renamedChangedFive(p: number, q: number, r: number, s: number, t: number) { return p * q * r - s + t; }\n",
      });
      const r6Report = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(r6Report, "tool-error");
      assertIncomparableDiagnostic(findParametersCheck(r6Report).diagnostics[0]);

      // Reset r6.ts and test delete-2 + rename-and-body-change-5 -> violation
      await applyFiles(repoRoot, {
        "src/r6.ts": "export function oldSix(a: number, b: number, c: number, d: number, e: number, f: number) { return a + b + c + d + e + f; }\n",
        "src/r2.ts": "export function renamedChangedFive(p: number, q: number, r: number, s: number, t: number) { return p * q * r - s + t; }\n",
      });
      const r2Report = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(r2Report, "violation");
      const r2Diag = findParametersCheck(r2Report).diagnostics[0];
      assertParameterViolation(r2Diag);
      assert.equal(r2Diag.path, "src/r2.ts");
      assert.equal(r2Diag.metric.after, 5);

      // No unmatched candidates -> new / violation
      await applyFiles(repoRoot, {
        "src/r2.ts": "export function oldTwo(a: number, b: number) { return a + b; }\n",
        "src/r0.ts": "export function brandNewFive(p: number, q: number, r: number, s: number, t: number) { return p + q + r + s + t; }\n",
      });
      const r0Report = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(r0Report, "violation");
      const r0Diag = findParametersCheck(r0Report).diagnostics[0];
      assertParameterViolation(r0Diag);
      assert.equal(r0Diag.metric.match, "new");
      assert.deepEqual(r0Diag.metric.candidates, []);
    }
  );

  // 2. Duplicate structure:
  //    a) Adding a 3rd identical 5-param function alongside 2 unchanged ones does NOT borrow a hash (violation / new)
  //    b) Deleting 2 identical 5-param functions and adding 1 renamed identical 5-param function -> duplicate structure is NOT unique -> INCOMPARABLE (2 candidates)
  await withParametersRepo(
    {
      "src/dup-borrow.ts": [
        "export function dupA(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
        "export function dupB(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
        "",
      ].join("\n"),
      "src/dup-ambig.ts": [
        "export function firstDup(a: number, b: number, c: number, d: number, e: number) { return a * 3 + b + c + d + e; }",
        "export function secondDup(a: number, b: number, c: number, d: number, e: number) { return a * 3 + b + c + d + e; }",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/dup-borrow.ts": [
          "export function dupA(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
          "export function dupB(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
          "export function dupC(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
          "",
        ].join("\n"),
      });
      const borrowReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(borrowReport, "violation");
      const borrowCheck = findParametersCheck(borrowReport);
      assert.equal(borrowCheck.diagnostics.length, 1);
      assertParameterViolation(borrowCheck.diagnostics[0]);
      assert.equal(borrowCheck.diagnostics[0].metric.match, "new");

      await applyFiles(repoRoot, {
        "src/dup-borrow.ts": [
          "export function dupA(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
          "export function dupB(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
          "",
        ].join("\n"),
        "src/dup-ambig.ts": [
          "export function renamedDup(a: number, b: number, c: number, d: number, e: number) { return a * 3 + b + c + d + e; }",
          "",
        ].join("\n"),
      });
      const ambigReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(ambigReport, "tool-error");
      const ambigDiag = findParametersCheck(ambigReport).diagnostics[0];
      assertIncomparableDiagnostic(ambigDiag);
      assert.equal(ambigDiag.metric.candidates.length, 2);
      assert.ok(ambigDiag.metric.candidates.every((c) => c.count === 5));
    }
  );

  // 3. Cross-file move (non-Git-rename): deleted from src/a.ts, added to src/b.ts -> treated as new in src/b.ts (no cross-file matching)
  await withParametersRepo(
    {
      "src/a.ts": [
        "export const keepA = 1;",
        "export function movedOutSix(a: number, b: number, c: number, d: number, e: number, f: number) { return a + b + c + d + e + f; }",
        "",
      ].join("\n"),
      "src/b.ts": "export const keepB = 1;\n",
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/a.ts": "export const keepA = 1;\n",
        "src/b.ts": [
          "export const keepB = 1;",
          "export function movedInFive(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
          "",
        ].join("\n"),
      });
      const crossCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(crossCli.status, 1, crossCli.stderr);
      const crossReport = parseCliJson(crossCli);
      assertRunReport(crossReport, "violation");
      const diag = findParametersCheck(crossReport).diagnostics[0];
      assertParameterViolation(diag);
      assert.equal(diag.path, "src/b.ts");
      assert.equal(diag.metric.before, null);
      assert.equal(diag.metric.after, 5);
      assert.equal(diag.metric.match, "new");
      assert.deepEqual(diag.metric.candidates, []);
    }
  );

  // 4. Policy validation, limit=0, zero matched files, ignored/deleted exclusion, SYNTAX_ERROR, and partial staging
  await withParametersRepo(
    {
      "src/ignored/skip.ts": "export const x = 1;\n",
      "src/deleted.ts": "export function gone(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }\n",
      "src/partial.ts": "export function ok(a: number) { return a; }\n",
    },
    async ({ repoRoot, headSha }) => {
      const invalidPolicies = [
        ["null parameters when selected", makeParametersPolicy(null)],
        ["missing parameters key", JSON.stringify({ version: 1, typecheck: null, expressions: [] })],
        ["unknown field in parameters", makeParametersPolicy({ files: ["src/**/*.ts"], ignores: [], limit: 4, mode: "full-file" })],
        ["negative limit", makeParametersPolicy({ files: ["src/**/*.ts"], ignores: [], limit: -1 })],
        ["non-integer limit", makeParametersPolicy({ files: ["src/**/*.ts"], ignores: [], limit: 2.5 })],
        ["empty files", makeParametersPolicy({ files: [], ignores: [], limit: 4 })],
        ["escaping files", makeParametersPolicy({ files: ["../outside/**/*.ts"], ignores: [], limit: 4 })],
        ["absolute ignores", makeParametersPolicy({ files: ["src/**/*.ts"], ignores: ["/tmp/**"], limit: 4 })],
      ];

      for (const [label, policyText] of invalidPolicies) {
        await applyFiles(repoRoot, { "quality-policy.json": policyText });
        const res = await runCliAsync(defaultCliArgs(repoRoot));
        assert.equal(res.status, 2, `${label}; stderr=${res.stderr}`);
        const report = parseCliJson(res);
        assertRunReport(report, "tool-error", { expectSnapshot: false });
        const allDiags = [...report.diagnostics, ...report.checks.flatMap((c) => c.diagnostics)];
        assert.ok(allDiags.some((d) => d.code === "INVALID_POLICY"), `${label}: expected INVALID_POLICY`);
      }

      // Zero matched files -> pass with filesExamined: 0
      await applyFiles(repoRoot, {
        "quality-policy.json": makeParametersPolicy({ files: ["src/missing/**/*.ts"], ignores: [], limit: 4 }),
      });
      const zeroReport = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(zeroReport, "pass");
      assert.equal(findParametersCheck(zeroReport).filesExamined, 0);

      // limit: 0 allowed (0 params pass, 1 param fails); ignored and deleted files not examined
      await applyFiles(repoRoot, {
        "quality-policy.json": makeParametersPolicy({ files: ["src/**/*.ts"], ignores: ["src/ignored/**"], limit: 0 }),
        "src/ignored/skip.ts": "export function ignoredBad(a: number) { return a; }\n",
        "src/deleted.ts": null,
        "src/zero-ok.ts": "export function zeroParams() { return 42; }\n",
      });
      const zeroLimitPass = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(zeroLimitPass, "pass");
      assert.equal(findParametersCheck(zeroLimitPass).filesExamined, 1);

      await applyFiles(repoRoot, {
        "src/one-bad.ts": "export function oneParam(a: number) { return a; }\n",
      });
      const zeroLimitFail = await runChecks(defaultRunOptions(repoRoot));
      assertRunReport(zeroLimitFail, "violation");
      const zeroLimitDiag = findParametersCheck(zeroLimitFail).diagnostics[0];
      assertParameterViolation(zeroLimitDiag);
      assert.equal(zeroLimitDiag.path, "src/one-bad.ts");
      assert.equal(zeroLimitDiag.metric.after, 1);
      assert.equal(zeroLimitDiag.metric.limit, 0);

      // Partial staging: index vs worktree vs commit
      await applyFiles(repoRoot, {
        "quality-policy.json": makeParametersPolicy({ files: ["src/partial.ts"], ignores: [], limit: 4 }),
        "src/zero-ok.ts": null,
        "src/one-bad.ts": null,
        "src/partial.ts": "export function partialFn(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }\n",
      });
      git(repoRoot, "add", "quality-policy.json", "src/partial.ts");
      await applyFiles(repoRoot, {
        "src/partial.ts": "export function partialFn(a: number) { return a; }\n",
      });

      const idxReport = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
      assertRunReport(idxReport, "violation");
      assert.equal(findParametersCheck(idxReport).diagnostics[0].metric.after, 5);

      const wtReport = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
      assertRunReport(wtReport, "pass");

      const commitReport = await runChecks(defaultRunOptions(repoRoot, { target: headSha, base: headSha }));
      assertRunReport(commitReport, "pass");
    }
  );

  // 5. SYNTAX_ERROR on untouched line of changed matched file -> tool-error / exit 2
  await withParametersRepo(
    {
      "src/broken.ts": [
        "export const broken = ;",
        "export const cleanTail = 1;",
        "",
      ].join("\n"),
    },
    async ({ repoRoot }) => {
      await applyFiles(repoRoot, {
        "src/broken.ts": [
          "export const broken = ;",
          "export const cleanTail = 2;",
          "",
        ].join("\n"),
      });

      const synCli = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(synCli.status, 2, synCli.stderr);
      const synReport = parseCliJson(synCli);
      assertRunReport(synReport, "tool-error");
      const synCheck = findParametersCheck(synReport);
      assert.equal(synCheck.outcome, "tool-error");
      assert.ok(
        synCheck.diagnostics.some((d) => d.kind === "tool-error" && d.code === "SYNTAX_ERROR" && d.path === "src/broken.ts")
      );
    }
  );
});

test("T2-06 full 3-check combination (typecheck + expressions + parameters) shares snapshot, session dir, cleanup, and combined outcomes", async () => {
  await withParametersRepo(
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
          expressions: [
            "no-nested-ternary",
            "harness/no-mixed-conditional",
            "harness/no-conditional-object",
          ].map((rule) => ({
            rule,
            mode: "changed-expression",
            files: ["src/**/*.ts", "tests/**/*.ts"],
            ignores: [],
          })),
          parameters: {
            files: ["src/**/*.ts", "tests/**/*.ts"],
            ignores: [],
            limit: 4,
          },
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

      // 1. Clean pass + pass + pass with isolated TMPDIR session observation
      let cleanReport;
      await withTempDir("t4-isolated-tmp-", async (rawTmp) => {
        const isolatedTmp = realpathSync(rawTmp);
        await withTempDir("t4-session-log-", async (logDir) => {
          const logPath = path.join(logDir, "session.log");
          await wrapTscForSessionLog(repoRoot, logPath);
          try {
            const cleanCli = await runCliAsync(
              defaultCliArgs(repoRoot, {
                checks: ["typecheck", "expressions", "parameters"],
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
      assert.deepEqual(cleanReport.checks.map((c) => c.id), ["typecheck", "expressions", "parameters"]);
      assert.equal(cleanReport.checks[0].filesExamined, null);
      assert.deepEqual(cleanReport.checks[0].scopes.map((s) => s.name), ["app", "test"]);
      assert.equal(cleanReport.checks[0].executions.length, 2);
      assert.equal(cleanReport.checks[1].filesExamined, 0);
      assert.equal(cleanReport.checks[2].filesExamined, 0);

      // Single-check parameters run shares identical targetIdentity & policyHash
      const paramOnlyReport = await runChecks(
        defaultRunOptions(repoRoot, { checks: ["parameters"], scopes: ["all"] })
      );
      assertRunReport(paramOnlyReport, "pass");
      assert.equal(paramOnlyReport.snapshot.targetIdentity, cleanReport.snapshot.targetIdentity);
      assert.equal(paramOnlyReport.snapshot.policyHash, cleanReport.snapshot.policyHash);

      // 2. typecheck pass + expressions pass + parameters violation -> exit 1
      await applyFiles(repoRoot, {
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          "export const greeting: string = greet('world');",
          "export function tooMany(a: number, b: number, c: number, d: number, e: number): number {",
          "  return a + b + c + d + e;",
          "}",
          "",
        ].join("\n"),
      });
      const paramFailCli = await runCliAsync(
        defaultCliArgs(repoRoot, {
          checks: ["typecheck", "expressions", "parameters"],
          scopes: ["app", "test"],
        })
      );
      assert.equal(paramFailCli.status, 1, paramFailCli.stderr);
      const paramFailReport = parseCliJson(paramFailCli);
      assertRunReport(paramFailReport, "violation");
      assert.equal(paramFailReport.checks[0].outcome, "pass");
      assert.equal(paramFailReport.checks[1].outcome, "pass");
      assert.equal(paramFailReport.checks[1].filesExamined, 1);
      assert.equal(paramFailReport.checks[2].outcome, "violation");
      assert.equal(paramFailReport.checks[2].filesExamined, 1);
      assertParameterViolation(paramFailReport.checks[2].diagnostics[0]);

      // 3. All 3 violate in reversed check order -> exit 1, order preserved
      await applyFiles(repoRoot, {
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          "export const greeting: number = greet('world');",
          "export function tooMany(a: number, b: number, c: number, d: number, e: number): number {",
          "  return (a > 0 ? 1 : b > 0 ? 2 : 3) + c + d + e;",
          "}",
          "",
        ].join("\n"),
      });
      const allFailReport = await runChecks(
        defaultRunOptions(repoRoot, {
          checks: ["parameters", "expressions", "typecheck"],
          scopes: ["app", "test"],
        })
      );
      assertRunReport(allFailReport, "violation");
      assert.deepEqual(allFailReport.checks.map((c) => c.id), ["parameters", "expressions", "typecheck"]);
      assert.equal(allFailReport.checks[0].outcome, "violation");
      assertParameterViolation(allFailReport.checks[0].diagnostics[0]);
      assert.equal(allFailReport.checks[1].outcome, "violation");
      assert.equal(allFailReport.checks[1].diagnostics[0].rule, "no-nested-ternary");
      assert.equal(allFailReport.checks[2].outcome, "violation");
      assert.ok(allFailReport.checks[2].diagnostics.some((d) => d.code === "TS2322"));

      // 4. typecheck pass + expressions pass + parameters INCOMPARABLE -> exit 2 (tool-error overrides everything)
      await applyFiles(repoRoot, {
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          "export const greeting: string = greet('world');",
          "export function oldSix(a: number, b: number, c: number, d: number, e: number, f: number): number {",
          "  return a + b + c + d + e + f;",
          "}",
          "",
        ].join("\n"),
      });
      git(repoRoot, "add", "src/app.ts");
      git(repoRoot, "commit", "-m", "commit 6-param baseline");
      await applyFiles(repoRoot, {
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          "export const greeting: string = greet('world');",
          "export function ambigFive(p: number, q: number, r: number, s: number, t: number): number {",
          "  return p * q - r + s * t;",
          "}",
          "",
        ].join("\n"),
      });
      const incompCli = await runCliAsync(
        defaultCliArgs(repoRoot, {
          checks: ["typecheck", "expressions", "parameters"],
          scopes: ["app", "test"],
        })
      );
      assert.equal(incompCli.status, 2, incompCli.stderr);
      const incompReport = parseCliJson(incompCli);
      assertRunReport(incompReport, "tool-error");
      assert.equal(incompReport.checks[0].outcome, "pass");
      assert.equal(incompReport.checks[1].outcome, "pass");
      assert.equal(incompReport.checks[2].outcome, "tool-error");
      assertIncomparableDiagnostic(incompReport.checks[2].diagnostics[0]);

      // Original repoRoot artifacts & manifests remain untouched (noEmit: true)
      assert.equal(existsSync(path.join(repoRoot, ".cache")), false);
      assert.equal(existsSync(path.join(repoRoot, "dist")), false);
      assert.deepEqual(await readFile(path.join(repoRoot, "package.json")), beforePkg);
      assert.deepEqual(await readFile(path.join(repoRoot, "pnpm-lock.yaml")), beforeLock);
      assert.notEqual(git(repoRoot, "status", "--porcelain"), beforeStatus);
    },
    { templateDir: snapshotTemplateRoot }
  );
});
