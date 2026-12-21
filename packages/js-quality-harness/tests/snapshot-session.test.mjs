import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runChecks } from "../src/run-checks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const cliPath = path.join(packageRoot, "src", "cli.mjs");
const testTypescript = path.join(packageRoot, "node_modules/typescript");
const templateRoot = path.join(here, "fixtures", "snapshot");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Snapshot Test",
  GIT_AUTHOR_EMAIL: "snapshot-test@example.com",
  GIT_COMMITTER_NAME: "Snapshot Test",
  GIT_COMMITTER_EMAIL: "snapshot-test@example.com",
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

async function copyConsumerTypescript(repoRoot, relDest = "node_modules/typescript") {
  const dest = path.join(repoRoot, relDest);
  await mkdir(path.dirname(dest), { recursive: true });
  await cp(testTypescript, dest, { recursive: true, dereference: true });
}

async function wrapTsc(repoRoot, hookBody, { relTsDir = "node_modules/typescript", forwardToReal = true } = {}) {
  const binPath = path.join(repoRoot, relTsDir, "bin/tsc");
  const lines = [
    "#!/usr/bin/env node",
    hookBody,
  ];
  if (forwardToReal) {
    lines.push('require("../lib/tsc.js");');
  }
  lines.push("");
  await writeFile(binPath, lines.join("\n"));
  await chmod(binPath, 0o755);
}

async function restoreTsc(repoRoot, relTsDir = "node_modules/typescript") {
  const binPath = path.join(repoRoot, relTsDir, "bin/tsc");
  await writeFile(binPath, "#!/usr/bin/env node\nrequire('../lib/tsc.js');\n");
  await chmod(binPath, 0o755);
}

async function withConsumerRepo(filesOrFn, maybeFn, options = {}) {
  const files = typeof filesOrFn === "function" ? {} : filesOrFn;
  const fn = typeof filesOrFn === "function" ? filesOrFn : maybeFn;
  const opts = typeof filesOrFn === "function" ? maybeFn || {} : options;

  return withTempDir("t2-snapshot-repo-", async (repoRoot) => {
    if (opts.useTemplate !== false) {
      await cp(templateRoot, repoRoot, { recursive: true });
    }
    await applyFiles(repoRoot, files);
    git(repoRoot, "init", "-b", "main");
    git(repoRoot, "config", "user.name", "Snapshot Test");
    git(repoRoot, "config", "user.email", "snapshot-test@example.com");
    let headSha = null;
    if (opts.initialCommit !== false) {
      git(repoRoot, "add", "-A");
      git(repoRoot, "commit", "-m", "initial snapshot fixture");
      headSha = git(repoRoot, "rev-parse", "HEAD");
    }
    if (opts.copyTypescript !== false) {
      await copyConsumerTypescript(repoRoot, opts.tsDest ?? "node_modules/typescript");
    }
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
  const parsed = JSON.parse(trimmed);
  assert.equal(typeof parsed, "object");
  assert.ok(parsed !== null && !Array.isArray(parsed));
  return parsed;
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
  if (diagnostic.range !== null) {
    assert.deepEqual(Object.keys(diagnostic.range).sort(), ["end", "start"]);
    assert.equal(typeof diagnostic.range.start.line, "number");
    assert.equal(typeof diagnostic.range.start.column, "number");
    assert.equal(typeof diagnostic.range.end.line, "number");
    assert.equal(typeof diagnostic.range.end.column, "number");
  }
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
    assert.ok(
      report.snapshot.baseRevision === null || typeof report.snapshot.baseRevision === "string"
    );
  } else if (report.snapshot !== null) {
    assert.deepEqual(
      Object.keys(report.snapshot).sort(),
      ["baseRevision", "policyHash", "targetIdentity"]
    );
  }
  if (report.tool !== null) {
    assert.deepEqual(Object.keys(report.tool).sort(), ["dirty", "lockHash", "revision"]);
    assert.equal(typeof report.tool.dirty, "boolean");
    assert.equal(typeof report.tool.lockHash, "string");
    assert.ok(report.tool.lockHash.length > 0);
    assert.ok(report.tool.revision === null || typeof report.tool.revision === "string");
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

function allDiagnostics(report) {
  return [...report.diagnostics, ...report.checks.flatMap((check) => check.diagnostics)];
}

function defaultRunOptions(repoRoot, overrides = {}) {
  return {
    repoRoot,
    target: "worktree",
    policyPath: "quality-policy.json",
    checks: ["typecheck"],
    scopes: ["all"],
    ...overrides,
  };
}

function defaultCliArgs(repoRoot, overrides = {}) {
  const args = [
    "--repo", repoRoot,
    "--target", overrides.target ?? "worktree",
    "--policy", overrides.policyPath ?? "quality-policy.json",
    "--checks", (overrides.checks ?? ["typecheck"]).join(","),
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

test("P0B-04 enforces index/commit target consistency guard for typecheck while keeping expressions/parameters snapshot-pure", async () => {
  const fullPolicy = JSON.stringify({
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
      { rule: "no-nested-ternary", mode: "changed-expression", files: ["src/**/*.ts"], ignores: [] },
    ],
    parameters: {
      files: ["src/**/*.ts"],
      ignores: [],
      limit: 4,
    },
  }, null, 2);

  await withConsumerRepo({ "quality-policy.json": fullPolicy }, async ({ repoRoot, headSha }) => {
    const pkgExport = await import("@tauruswood/js-quality-harness");
    assert.equal(pkgExport.runChecks, runChecks);

    // 1. Partial staging: bad index, clean worktree
    await writeFile(
      path.join(repoRoot, "src/app.ts"),
      [
        'import { greet } from "@alias/helper.js";',
        'export const greeting: number = "staged-bad";',
        "export const badNested = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
        "export function tooMany(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
        "export const keepGreet = greet;",
        "",
      ].join("\n")
    );
    git(repoRoot, "add", "src/app.ts");
    await writeFile(
      path.join(repoRoot, "src/app.ts"),
      'import { greet } from "@alias/helper.js";\nexport const greeting: string = greet("clean");\n'
    );

    // expressions & parameters alone read strictly from staged index snapshot
    const exprIndexCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", checks: ["expressions"] }), { cwd: repoRoot });
    assert.equal(exprIndexCli.status, 1, exprIndexCli.stderr);
    assertRunReport(parseCliJson(exprIndexCli), "violation");

    const paramIndexCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", checks: ["parameters"] }), { cwd: repoRoot });
    assert.equal(paramIndexCli.status, 1, paramIndexCli.stderr);
    assertRunReport(parseCliJson(paramIndexCli), "violation");

    // typecheck (alone and combined) under partial staging fails closed with WORKTREE_MISMATCH
    for (const checks of [["typecheck"], ["typecheck", "expressions"], ["expressions", "typecheck", "parameters"]]) {
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", checks }), { cwd: repoRoot });
      assert.equal(res.status, 2, checks.join(","));
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error");
      assert.ok(allDiagnostics(report).some((d) => d.code === "WORKTREE_MISMATCH"), checks.join(","));
    }

    // Worktree is clean, so worktree typecheck passes
    const worktreeCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }), { cwd: repoRoot });
    assert.equal(worktreeCli.status, 0, worktreeCli.stderr);
    assertRunReport(parseCliJson(worktreeCli), "pass");

    // 2. Flip: clean index, bad worktree
    git(repoRoot, "add", "src/app.ts");
    await writeFile(
      path.join(repoRoot, "src/app.ts"),
      [
        'export const greeting: number = "worktree-bad";',
        "export const badNested = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
        "export function tooMany(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
        "",
      ].join("\n")
    );

    const cleanExprIndex = await runChecks(defaultRunOptions(repoRoot, { target: "index", checks: ["expressions"] }));
    assertRunReport(cleanExprIndex, "pass");
    const cleanParamIndex = await runChecks(defaultRunOptions(repoRoot, { target: "index", checks: ["parameters"] }));
    assertRunReport(cleanParamIndex, "pass");

    const flippedMismatch = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", checks: ["typecheck"] }), { cwd: repoRoot });
    assert.equal(flippedMismatch.status, 2, flippedMismatch.stderr);
    const flippedReport = parseCliJson(flippedMismatch);
    assertRunReport(flippedReport, "tool-error");
    assert.ok(allDiagnostics(flippedReport).some((d) => d.code === "WORKTREE_MISMATCH"));

    // 3. Full staging (worktree == index): clean passes, broken reports TS2322
    git(repoRoot, "checkout", "--", "src/app.ts");
    const fullStagedPass = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", checks: ["typecheck"] }), { cwd: repoRoot });
    assert.equal(fullStagedPass.status, 0, fullStagedPass.stderr);
    assertRunReport(parseCliJson(fullStagedPass), "pass");

    await writeFile(path.join(repoRoot, "src/app.ts"), 'export const greeting: number = "full-staged-bad";\n');
    git(repoRoot, "add", "src/app.ts");
    const fullStagedFail = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", checks: ["typecheck"] }), { cwd: repoRoot });
    assert.equal(fullStagedFail.status, 1, fullStagedFail.stderr);
    const fullStagedFailReport = parseCliJson(fullStagedFail);
    assertRunReport(fullStagedFailReport, "violation");
    assert.ok(fullStagedFailReport.checks[0].diagnostics.some((d) => d.code === "TS2322" && d.path === "src/app.ts"));

    // 4. Commit target
    git(repoRoot, "commit", "-m", "commit with type error");
    const badCommit = git(repoRoot, "rev-parse", "HEAD");

    await writeFile(
      path.join(repoRoot, "src/app.ts"),
      'import { greet } from "@alias/helper.js";\nexport const greeting: string = greet("fixed-in-c3");\n'
    );
    git(repoRoot, "add", "src/app.ts");
    git(repoRoot, "commit", "-m", "fixed commit");
    const goodCommit = git(repoRoot, "rev-parse", "HEAD");

    // Clean checkout at goodCommit passes typecheck
    const cleanCommitCli = await runCliAsync(
      defaultCliArgs(repoRoot, { target: goodCommit, base: badCommit, checks: ["typecheck"] }),
      { cwd: repoRoot }
    );
    assert.equal(cleanCommitCli.status, 0, cleanCommitCli.stderr);
    assertRunReport(parseCliJson(cleanCommitCli), "pass");

    // Clean checkout on DIFFERENT commit (HEAD=goodCommit, target=badCommit) fails closed with WORKTREE_MISMATCH
    const wrongCommitCli = await runCliAsync(
      defaultCliArgs(repoRoot, { target: badCommit, base: headSha, checks: ["typecheck"] }),
      { cwd: repoRoot }
    );
    assert.equal(wrongCommitCli.status, 2, wrongCommitCli.stderr);
    const wrongCommitReport = parseCliJson(wrongCommitCli);
    assertRunReport(wrongCommitReport, "tool-error");
    assert.ok(allDiagnostics(wrongCommitReport).some((d) => d.code === "WORKTREE_MISMATCH"));

    // Dirty worktree at goodCommit fails closed with WORKTREE_MISMATCH for typecheck
    await writeFile(
      path.join(repoRoot, "src/app.ts"),
      [
        'export const greeting: number = "staged-noise";',
        "export const badNested = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
        "export function tooMany(a: number, b: number, c: number, d: number, e: number) { return a + b + c + d + e; }",
        "",
      ].join("\n")
    );
    git(repoRoot, "add", "src/app.ts");
    await writeFile(path.join(repoRoot, "src/app.ts"), 'export const greeting: number = "worktree-noise";\n');

    const dirtyCommitCli = await runCliAsync(
      defaultCliArgs(repoRoot, { target: goodCommit, base: badCommit, checks: ["typecheck"] }),
      { cwd: repoRoot }
    );
    assert.equal(dirtyCommitCli.status, 2, dirtyCommitCli.stderr);
    const dirtyCommitReport = parseCliJson(dirtyCommitCli);
    assertRunReport(dirtyCommitReport, "tool-error");
    assert.ok(allDiagnostics(dirtyCommitReport).some((d) => d.code === "WORKTREE_MISMATCH"));

    // expressions / parameters alone still ignore dirty index and worktree in commit mode
    const exprCommitReport = await runChecks(
      defaultRunOptions(repoRoot, { target: goodCommit, base: badCommit, checks: ["expressions"] })
    );
    assertRunReport(exprCommitReport, "pass");
    assert.equal(exprCommitReport.snapshot.baseRevision, badCommit);

    const paramCommitReport = await runChecks(
      defaultRunOptions(repoRoot, { target: goodCommit, base: badCommit, checks: ["parameters"] })
    );
    assertRunReport(paramCommitReport, "pass");
    assert.equal(paramCommitReport.snapshot.baseRevision, badCommit);
  });
});

test("T2-02 reads policy, tsconfig, baseline, and path aliases strictly from the selected snapshot and blocks diverged index typecheck", async () => {
  await withConsumerRepo(async ({ repoRoot }) => {
    await applyFiles(repoRoot, {
      "scripts/staged-baseline.txt": "# staged baseline\n",
      "src/staged-alias/helper.ts": "export function greet(name: string): string { return `staged:${name}`; }\n",
      "tsconfig.staged.json": JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          baseUrl: ".",
          paths: { "@alias/*": ["./src/staged-alias/*"] },
        },
        include: ["src/app.ts", "src/staged-alias/**/*.ts"],
      }, null, 2),
      "quality-policy.staged.json": JSON.stringify({
        version: 1,
        typecheck: {
          baseline: "scripts/staged-baseline.txt",
          timeoutMs: 60_000,
          scopes: { staged: ["-p", "tsconfig.staged.json"] },
        },
        expressions: [{ rule: "no-nested-ternary", mode: "full-file", files: ["src/**/*.ts"], ignores: [] }],
        parameters: null,
      }, null, 2),
      "quality-policy.json": JSON.stringify({
        version: 1,
        typecheck: {
          baseline: "scripts/staged-baseline.txt",
          timeoutMs: 60_000,
          scopes: { app: ["-p", "tsconfig.staged.json"] },
        },
        expressions: [{ rule: "no-nested-ternary", mode: "full-file", files: ["src/**/*.ts"], ignores: [] }],
        parameters: null,
      }, null, 2),
    });
    git(repoRoot, "add", "-A");

    // Full staging (index == worktree): typecheck on index passes
    const fullIndexReport = await runChecks(defaultRunOptions(repoRoot, { target: "index", scopes: ["app"] }));
    assertRunReport(fullIndexReport, "pass");

    // Mutate worktree so all four artifacts diverge and staged-only policy disappears from worktree
    await applyFiles(repoRoot, {
      "quality-policy.staged.json": null,
      "tsconfig.staged.json": null,
      "scripts/staged-baseline.txt": null,
      "src/staged-alias/helper.ts": "export function greet(name: string): number { return name.length; }\n",
      "src/worktree-alias/helper.ts": "export function greet(name: string): number { return name.length; }\n",
      "tsconfig.worktree.json": JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          baseUrl: ".",
          paths: { "@alias/*": ["./src/worktree-alias/*"] },
        },
        include: ["src/app.ts", "src/worktree-alias/**/*.ts"],
      }, null, 2),
      "quality-policy.json": JSON.stringify({
        version: 1,
        typecheck: {
          baseline: null,
          timeoutMs: 60_000,
          scopes: { app: ["-p", "tsconfig.worktree.json"] },
        },
        expressions: [{ rule: "no-nested-ternary", mode: "full-file", files: ["src/**/*.ts"], ignores: [] }],
        parameters: null,
      }, null, 2),
    });

    // Diverged index typecheck must fail closed with WORKTREE_MISMATCH
    const divergedIndexReport = await runChecks(defaultRunOptions(repoRoot, { target: "index", scopes: ["app"] }));
    assertRunReport(divergedIndexReport, "tool-error");
    assert.ok(allDiagnostics(divergedIndexReport).some((d) => d.code === "WORKTREE_MISMATCH"));

    // Worktree typecheck uses worktree policy/tsconfig/alias and reports TS2322 with distinct hashes
    const worktreeReport = await runChecks(defaultRunOptions(repoRoot, { target: "worktree", scopes: ["app"] }));
    assertRunReport(worktreeReport, "violation");
    assert.ok(worktreeReport.checks[0].diagnostics.some((d) => d.code === "TS2322"));
    assert.notEqual(fullIndexReport.snapshot.policyHash, worktreeReport.snapshot.policyHash);
    assert.notEqual(fullIndexReport.snapshot.targetIdentity, worktreeReport.snapshot.targetIdentity);

    // Policy staged only in index still succeeds for expressions in index mode and fails closed in worktree mode
    const stagedOnlyExprIndex = await runChecks(
      defaultRunOptions(repoRoot, { target: "index", policyPath: "quality-policy.staged.json", checks: ["expressions"], scopes: ["all"] })
    );
    assertRunReport(stagedOnlyExprIndex, "pass");

    const stagedOnlyPolicyWorktree = await runChecks(
      defaultRunOptions(repoRoot, { target: "worktree", policyPath: "quality-policy.staged.json", checks: ["expressions"], scopes: ["all"] })
    );
    assertRunReport(stagedOnlyPolicyWorktree, "tool-error", { expectSnapshot: false });
  });
});

test("T2-03 handles add/delete/rename, space and non-ASCII paths, symlinks, binary identity, and rejects unsupported entries", async () => {
  await withConsumerRepo(
    {
      "src/obsolete-err.ts": 'export const stale: number = "will-be-deleted";\n',
      "tsconfig.app.json": JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          baseUrl: ".",
          paths: { "@alias/*": ["./src/alias/*"] },
        },
        include: ["src/**/*.ts"],
      }, null, 2),
    },
    async ({ repoRoot }) => {
      await rm(path.join(repoRoot, "src/obsolete-err.ts"));
      await applyFiles(repoRoot, {
        "src/dir with space/模块 café.ts": "export const label = 'café';\n",
        "src/alias/alt.ts": "export function greet(name: string): string { return `alt:${name}`; }\n",
        "src/app.ts": [
          'import { greet } from "@alias/helper.js";',
          'import { label } from "./dir with space/模块 café.js";',
          'import { greet as linkGreet } from "./link-helper.js";',
          "export const greeting: string = `${greet(label)}:${linkGreet('ok')}`;",
        ].join("\n") + "\n",
        "assets/logo.bin": Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        "dist/ignored.js": "const ignored = true;\n",
        "node_modules/ignored-pkg/index.js": "module.exports = {};\n",
      });
      await mkdir(path.join(repoRoot, "tests/renamed test"), { recursive: true });
      git(repoRoot, "mv", "tests/app.test.ts", "tests/renamed test/套件 1.test.ts");
      await writeFile(
        path.join(repoRoot, "tests/renamed test/套件 1.test.ts"),
        'import { greeting } from "../../src/app.js";\nexport const testCheck: string = greeting;\n'
      );
      await symlink("./alias/helper.ts", path.join(repoRoot, "src/link-helper.ts"));

      const worktreePass = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
      assertRunReport(worktreePass, "pass");

      // Untracked ignored file changes must not alter worktree targetIdentity
      await writeFile(path.join(repoRoot, "dist/ignored-2.js"), "export {};\n");
      const worktreePassAgain = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
      assertRunReport(worktreePassAgain, "pass");
      assert.equal(worktreePassAgain.snapshot.targetIdentity, worktreePass.snapshot.targetIdentity);

      // Worktree differs from index, so typecheck on index fails closed with WORKTREE_MISMATCH
      const indexBeforeStage = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
      assertRunReport(indexBeforeStage, "tool-error");
      assert.ok(allDiagnostics(indexBeforeStage).some((d) => d.code === "WORKTREE_MISMATCH"));

      // Mutating binary asset changes targetIdentity while staying pass
      await writeFile(
        path.join(repoRoot, "assets/logo.bin"),
        Buffer.from([0x00, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      );
      const afterBinaryEdit = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
      assertRunReport(afterBinaryEdit, "pass");
      assert.notEqual(afterBinaryEdit.snapshot.targetIdentity, worktreePass.snapshot.targetIdentity);

      // Changing internal symlink target changes targetIdentity
      await rm(path.join(repoRoot, "src/link-helper.ts"));
      await symlink("./alias/alt.ts", path.join(repoRoot, "src/link-helper.ts"));
      const afterSymlinkEdit = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
      assertRunReport(afterSymlinkEdit, "pass");
      assert.notEqual(afterSymlinkEdit.snapshot.targetIdentity, afterBinaryEdit.snapshot.targetIdentity);

      // Staging everything makes index and worktree identities identical and typecheck passes
      git(repoRoot, "add", "-A");
      const indexAfterStage = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
      assertRunReport(indexAfterStage, "pass");
      assert.equal(indexAfterStage.snapshot.targetIdentity, afterSymlinkEdit.snapshot.targetIdentity);
    }
  );

  // Escaping symlink
  await withConsumerRepo(async ({ repoRoot }) => {
    await withTempDir("t2-outside-target-", async (outsideDir) => {
      const outsideFile = path.join(outsideDir, "secret.ts");
      await writeFile(outsideFile, "export const secret = 1;\n");
      await symlink(outsideFile, path.join(repoRoot, "src/escape.ts"));
      git(repoRoot, "add", "src/escape.ts");
      for (const target of ["worktree", "index"]) {
        const res = await runCliAsync(defaultCliArgs(repoRoot, { target }));
        assert.equal(res.status, 2);
        assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
      }
    });
  });

  // Cyclic symlink
  await withConsumerRepo(async ({ repoRoot }) => {
    await symlink("./cycle-b.ts", path.join(repoRoot, "src/cycle-a.ts"));
    await symlink("./cycle-a.ts", path.join(repoRoot, "src/cycle-b.ts"));
    git(repoRoot, "add", "src/cycle-a.ts", "src/cycle-b.ts");
    const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }));
    assert.equal(res.status, 2);
    assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
  });

  // Submodule (.gitmodules / gitlink 160000)
  await withConsumerRepo(async ({ repoRoot }) => {
    await withConsumerRepo({ "README.md": "submodule\n" }, async ({ repoRoot: subRepo }) => {
      execFileSync(
        "git",
        ["-c", "protocol.file.allow=always", "submodule", "add", subRepo, "vendor/sub"],
        { cwd: repoRoot, env: GIT_ENV, encoding: "utf8" }
      );
      for (const target of ["worktree", "index"]) {
        const res = await runCliAsync(defaultCliArgs(repoRoot, { target }));
        assert.equal(res.status, 2);
        assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
      }
    }, { copyTypescript: false });
  });

  // Tracked node_modules/ and tracked .harness/cache/ must be rejected, not silently omitted
  for (const trackedForbidden of ["node_modules/tracked-pkg/index.js", ".harness/cache/state.json"]) {
    await withConsumerRepo(async ({ repoRoot }) => {
      await applyFiles(repoRoot, { [trackedForbidden]: "tracked\n" });
      git(repoRoot, "add", "-f", trackedForbidden);
      for (const target of ["index", "worktree"]) {
        const res = await runCliAsync(defaultCliArgs(repoRoot, { target }));
        assert.equal(res.status, 2);
        assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
      }
    });
  }
});

test("T2-04 keeps targetIdentity stable on index stat refresh and deterministically detects mid-run mutations", async () => {
  await withConsumerRepo(async ({ repoRoot, headSha }) => {
    const first = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
    assertRunReport(first, "pass");

    const future = new Date(Date.now() + 5_000);
    await utimes(path.join(repoRoot, "src/app.ts"), future, future);
    git(repoRoot, "update-index", "--really-refresh");

    const second = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
    assertRunReport(second, "pass");
    assert.equal(second.snapshot.targetIdentity, first.snapshot.targetIdentity);

    // 1. Mid-run worktree mutation during worktree mode -> INPUT_CHANGED / exit 2
    await withTempDir("t2-iso-wt-", async (rawTmp) => {
      const isolatedTmp = realpathSync(rawTmp);
      await wrapTsc(
        repoRoot,
        [
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(path.join(repoRoot, "src/app.ts"))}, "\\nexport const mutated = 1;\\n");`,
        ].join("\n")
      );
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }), {
        env: { TMPDIR: isolatedTmp },
      });
      assert.equal(res.status, 2, res.stderr);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error");
      assert.ok(report.diagnostics.some((d) => d.code === "INPUT_CHANGED"));
      assert.deepEqual(readdirSync(isolatedTmp), []);
    });

    // Reset worktree
    git(repoRoot, "checkout", "--", "src/app.ts");

    // 2. Mid-run index mutation during clean index mode -> INPUT_CHANGED / exit 2
    await withTempDir("t2-iso-idx-", async (rawTmp) => {
      const isolatedTmp = realpathSync(rawTmp);
      await wrapTsc(
        repoRoot,
        [
          'const fs = require("node:fs");',
          'const { execFileSync } = require("node:child_process");',
          `const repoRoot = ${JSON.stringify(repoRoot)};`,
          `const filePath = ${JSON.stringify(path.join(repoRoot, "src/staged-mid-run.ts"))};`,
          'if (!fs.existsSync(filePath)) {',
          '  fs.writeFileSync(filePath, "export const mid = 1;\\n");',
          '  execFileSync("git", ["add", "src/staged-mid-run.ts"], { cwd: repoRoot });',
          '}',
        ].join("\n")
      );
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", scopes: ["app"] }), {
        env: { TMPDIR: isolatedTmp },
      });
      assert.equal(res.status, 2, res.stderr);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error");
      assert.ok(report.diagnostics.some((d) => d.code === "INPUT_CHANGED"));
      assert.deepEqual(readdirSync(isolatedTmp), []);
    });

    // Reset index & remove mid-run file
    git(repoRoot, "rm", "-f", "src/staged-mid-run.ts");

    // 3. Mid-run worktree mutation during clean index mode -> exit 2 (INPUT_CHANGED / WORKTREE_MISMATCH)
    await withTempDir("t2-iso-idx-wt-", async (rawTmp) => {
      const isolatedTmp = realpathSync(rawTmp);
      await wrapTsc(
        repoRoot,
        [
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(path.join(repoRoot, "src/app.ts"))}, "\\nexport const wtDirtyInIdx = 1;\\n");`,
        ].join("\n")
      );
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "index", scopes: ["app"] }), {
        env: { TMPDIR: isolatedTmp },
      });
      assert.equal(res.status, 2, res.stderr);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error");
      assert.ok(allDiagnostics(report).some((d) => ["INPUT_CHANGED", "WORKTREE_MISMATCH"].includes(d.code)));
      assert.deepEqual(readdirSync(isolatedTmp), []);
    });

    git(repoRoot, "checkout", "--", "src/app.ts");

    // 4. Mid-run worktree mutation during clean commit mode -> exit 2 (INPUT_CHANGED / WORKTREE_MISMATCH)
    await withTempDir("t2-iso-commit-wt-", async (rawTmp) => {
      const isolatedTmp = realpathSync(rawTmp);
      await wrapTsc(
        repoRoot,
        [
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(path.join(repoRoot, "src/app.ts"))}, "\\nexport const wtDirtyInCommit = 1;\\n");`,
        ].join("\n")
      );
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: headSha, base: headSha, scopes: ["app"] }), {
        env: { TMPDIR: isolatedTmp },
      });
      assert.equal(res.status, 2, res.stderr);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error");
      assert.ok(allDiagnostics(report).some((d) => ["INPUT_CHANGED", "WORKTREE_MISMATCH"].includes(d.code)));
      assert.deepEqual(readdirSync(isolatedTmp), []);
    });

    await restoreTsc(repoRoot);
  });
});

test("T2-05 / P0B-01 fails closed with exit 2 on removed prepareDependencies flags/options, invalid args/policy, and Git edge states", async () => {
  // Missing base in commit mode, nonexistent commit SHA
  await withConsumerRepo(async ({ repoRoot, headSha }) => {
    const noBaseRes = await runCliAsync(defaultCliArgs(repoRoot, { target: headSha }));
    assert.equal(noBaseRes.status, 2);
    assertRunReport(parseCliJson(noBaseRes), "tool-error", { expectSnapshot: false });

    const missingShaRes = await runCliAsync(
      defaultCliArgs(repoRoot, { target: "0000000000000000000000000000000000000000", base: headSha })
    );
    assert.equal(missingShaRes.status, 2);
    assertRunReport(parseCliJson(missingShaRes), "tool-error", { expectSnapshot: false });
  });

  // Shallow clone lacking base revision
  await withConsumerRepo(async ({ repoRoot: originRoot, headSha: firstCommit }) => {
    await writeFile(path.join(originRoot, "src/second.ts"), "export const second = 2;\n");
    git(originRoot, "add", "src/second.ts");
    git(originRoot, "commit", "-m", "second commit");
    const secondCommit = git(originRoot, "rev-parse", "HEAD");

    await withTempDir("t2-shallow-", async (shallowRoot) => {
      execFileSync("git", ["clone", "--depth", "1", `file://${originRoot}`, shallowRoot], {
        env: GIT_ENV,
        encoding: "utf8",
      });
      const res = await runCliAsync(defaultCliArgs(shallowRoot, { target: secondCommit, base: firstCommit }));
      assert.equal(res.status, 2);
      assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
    });
  }, { copyTypescript: false });

  // Unmerged index conflict
  await withConsumerRepo(async ({ repoRoot }) => {
    git(repoRoot, "checkout", "-b", "branch-a");
    await writeFile(path.join(repoRoot, "src/conflict.ts"), "export const v = 'a';\n");
    git(repoRoot, "add", "src/conflict.ts");
    git(repoRoot, "commit", "-m", "branch-a");

    git(repoRoot, "checkout", "main");
    await writeFile(path.join(repoRoot, "src/conflict.ts"), "export const v = 'main';\n");
    git(repoRoot, "add", "src/conflict.ts");
    git(repoRoot, "commit", "-m", "main change");

    assert.throws(() => git(repoRoot, "merge", "branch-a"));
    const stageOutput = git(repoRoot, "ls-files", "--unmerged");
    assert.ok(stageOutput.length > 0);

    const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "index" }));
    assert.equal(res.status, 2);
    assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
  });

  // Empty repo (no HEAD)
  await withConsumerRepo({}, async ({ repoRoot }) => {
    git(repoRoot, "add", "-A");
    for (const target of ["worktree", "index"]) {
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target }));
      assert.equal(res.status, 2);
      assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
    }
  }, { initialCommit: false });

  // P0B-01: removed --prepare-dependencies / options.prepareDependencies and invalid CLI/policy inputs
  await withConsumerRepo(async ({ repoRoot }) => {
    const invalidCliCases = [
      ["missing repo", ["--target", "worktree", "--policy", "quality-policy.json", "--checks", "typecheck", "--format", "json"]],
      ["unknown flag", [...defaultCliArgs(repoRoot), "--update-baseline"]],
      ["removed --prepare-dependencies none", [...defaultCliArgs(repoRoot), "--prepare-dependencies", "none"]],
      ["removed --prepare-dependencies offline-install", [...defaultCliArgs(repoRoot), "--prepare-dependencies", "offline-install"]],
      ["non-default scopes without typecheck", defaultCliArgs(repoRoot, { checks: ["expressions"], scopes: ["app"] })],
      ["policy path escape", defaultCliArgs(repoRoot, { policyPath: "../outside.json" })],
      ["missing policy file", defaultCliArgs(repoRoot, { policyPath: "missing-policy.json" })],
      ["duplicate checks", defaultCliArgs(repoRoot, { checks: ["typecheck", "typecheck"] })],
      ["unknown check", defaultCliArgs(repoRoot, { checks: ["lint"] })],
      ["invalid format", defaultCliArgs(repoRoot, { format: "text" })],
    ];
    for (const [label, args] of invalidCliCases) {
      const res = await runCliAsync(args);
      assert.equal(res.status, 2, `${label}; stderr=${res.stderr}`);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error", { expectSnapshot: false });
      assert.ok(res.stderr.trim().length > 0, `${label} should emit human hint to stderr`);
      if (label.startsWith("removed --prepare-dependencies")) {
        assert.ok(report.diagnostics.some((d) => d.code === "INVALID_ARGUMENT"), label);
      }
    }

    // API rejection of options.prepareDependencies
    for (const prepValue of ["none", "offline-install"]) {
      const report = await runChecks({
        ...defaultRunOptions(repoRoot),
        prepareDependencies: prepValue,
      });
      assertRunReport(report, "tool-error", { expectSnapshot: false });
      assert.ok(report.diagnostics.some((d) => d.code === "INVALID_ARGUMENT"), `prepareDependencies=${prepValue}`);
    }

    // Normal call without prepareDependencies passes
    const normalRes = await runCliAsync(defaultCliArgs(repoRoot));
    assert.equal(normalRes.status, 0, normalRes.stderr);
    assertRunReport(parseCliJson(normalRes), "pass");

    // Invalid JSON in policy file
    await writeFile(path.join(repoRoot, "quality-policy.json"), "{ invalid json");
    const badPolicyRes = await runCliAsync(defaultCliArgs(repoRoot));
    assert.equal(badPolicyRes.status, 2);
    const badPolicyReport = parseCliJson(badPolicyRes);
    assertRunReport(badPolicyReport, "tool-error", { expectSnapshot: false });
    assert.ok(badPolicyReport.diagnostics.some((d) => d.code === "INVALID_POLICY"));
  });
});

test("T2-06 shares one session across scopes, overrides pass on cleanup failure deterministically, and preserves repoRoot manifests", async () => {
  await withConsumerRepo(
    {
      "quality-policy.json": JSON.stringify({
        version: 1,
        typecheck: {
          baseline: null,
          timeoutMs: 60_000,
          scopes: {
            app: ["-p", "tsconfig.app.json"],
            test: ["-p", "tsconfig.test.json"],
          },
        },
        expressions: [{ rule: "no-nested-ternary", mode: "full-file", files: ["src/**/*.ts"], ignores: [] }],
        parameters: { files: ["src/**/*.ts"], ignores: [], limit: 4 },
      }, null, 2),
    },
    async ({ repoRoot }) => {
      const beforeStatus = git(repoRoot, "status", "--porcelain");
      const beforeStage = git(repoRoot, "ls-files", "--stage");
      const beforePkg = await readFile(path.join(repoRoot, "package.json"));
      const beforeLock = await readFile(path.join(repoRoot, "pnpm-lock.yaml"));

      // Multi-scope session shares one lightweight session dir without mirroring node_modules
      let multiReport;
      await withTempDir("t2-isolated-tmp-", async (rawTmp) => {
        const isolatedTmp = realpathSync(rawTmp);
        await withTempDir("t2-session-log-", async (logDir) => {
          const logPath = path.join(logDir, "session.log");
          await wrapTsc(
            repoRoot,
            [
              'const fs = require("node:fs");',
              'const path = require("node:path");',
              `const logPath = ${JSON.stringify(logPath)};`,
              'const tmp = process.env.TMPDIR;',
              'const entries = fs.readdirSync(tmp).filter((name) => name.startsWith("js-quality-harness-")).map((name) => ({',
              '  name,',
              '  hasNodeModules: fs.existsSync(path.join(tmp, name, "node_modules")),',
              '}));',
              'fs.appendFileSync(logPath, JSON.stringify({ entries }) + "\\n");',
            ].join("\n")
          );
          try {
            const multiCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app", "test"] }), {
              env: { TMPDIR: isolatedTmp },
            });
            assert.equal(multiCli.status, 0, multiCli.stderr);
            assert.deepEqual(readdirSync(isolatedTmp), []);
            const records = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
            assert.equal(records.length, 2);
            const names = new Set();
            for (const rec of records) {
              assert.equal(rec.entries.length, 1);
              assert.equal(rec.entries[0].hasNodeModules, false);
              names.add(rec.entries[0].name);
            }
            assert.equal(names.size, 1, "both scopes must share one session dir");
            multiReport = parseCliJson(multiCli);
          } finally {
            await restoreTsc(repoRoot);
          }
        });
      });

      assertRunReport(multiReport, "pass");
      assert.equal(multiReport.checks.length, 1);
      assert.equal(multiReport.checks[0].id, "typecheck");
      assert.equal(multiReport.checks[0].filesExamined, null);
      assert.deepEqual(
        multiReport.checks[0].scopes.map((s) => s.name),
        ["app", "test"]
      );
      assert.equal(multiReport.checks[0].executions.length, 2);

      const allScopesReport = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
      assertRunReport(allScopesReport, "pass");
      assert.equal(allScopesReport.snapshot.targetIdentity, multiReport.snapshot.targetIdentity);
      assert.equal(allScopesReport.snapshot.policyHash, multiReport.snapshot.policyHash);

      // Single and combined checks all pass without prepareDependencies
      for (const checks of [["expressions"], ["parameters"], ["typecheck", "expressions"]]) {
        const res = await runCliAsync(defaultCliArgs(repoRoot, { checks }));
        assert.equal(res.status, 0, `${checks.join(",")}: ${res.stderr}`);
        assertRunReport(parseCliJson(res), "pass");
      }

      // Deterministic cleanup failure overrides pass to CLEANUP_FAILED / exit 2
      await withTempDir("t2-cleanup-tmp-", async (rawTmp) => {
        const isolatedTmp = realpathSync(rawTmp);
        await withTempDir("t2-cleanup-marker-", async (markerDir) => {
          const markerPath = path.join(markerDir, "locked.txt");
          await wrapTsc(
            repoRoot,
            [
              'const fs = require("node:fs");',
              'const path = require("node:path");',
              'const tmp = process.env.TMPDIR;',
              'const dirs = fs.readdirSync(tmp).filter((name) => name.startsWith("js-quality-harness-"));',
              'if (dirs.length !== 1) { process.stderr.write("EXPECTED_ONE_SESSION_DIR\\n"); process.exit(3); }',
              'const lockedDir = path.join(tmp, dirs[0], "locked-sub");',
              'fs.mkdirSync(lockedDir, { recursive: true });',
              'fs.writeFileSync(path.join(lockedDir, "keep.txt"), "keep-me\\n");',
              'fs.chmodSync(lockedDir, 0o555);',
              `fs.writeFileSync(${JSON.stringify(markerPath)}, lockedDir);`,
            ].join("\n")
          );
          const cleanupCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }), {
            env: { TMPDIR: isolatedTmp },
          });
          assert.equal(existsSync(markerPath), true, "wrapper must have locked session subdir");
          assert.equal(cleanupCli.status, 2, cleanupCli.stderr);
          const cleanupReport = parseCliJson(cleanupCli);
          assertRunReport(cleanupReport, "tool-error");
          assert.ok(cleanupReport.diagnostics.some((d) => d.code === "CLEANUP_FAILED"));
        });
      });

      await restoreTsc(repoRoot);

      // Original repoRoot manifests and git index remain untouched
      assert.equal(git(repoRoot, "status", "--porcelain"), beforeStatus);
      assert.equal(git(repoRoot, "ls-files", "--stage"), beforeStage);
      assert.deepEqual(await readFile(path.join(repoRoot, "package.json")), beforePkg);
      assert.deepEqual(await readFile(path.join(repoRoot, "pnpm-lock.yaml")), beforeLock);
    }
  );
});

test("T2-07 allows ignored composite build artifacts in consumer repo, isolates expressions/parameters from ignored files, and never falls back to harness typescript", async () => {
  await withConsumerRepo(
    {
      "tsconfig.app.json": JSON.stringify({
        compilerOptions: {
          composite: true,
          tsBuildInfoFile: ".cache/build.tsbuildinfo",
          outDir: "dist",
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          baseUrl: ".",
          paths: { "@alias/*": ["./src/alias/*"] },
        },
        include: ["src/**/*.ts"],
      }, null, 2),
      "quality-policy.json": JSON.stringify({
        version: 1,
        typecheck: {
          baseline: null,
          timeoutMs: 60_000,
          scopes: { app: ["-p", "tsconfig.app.json"] },
        },
        expressions: [{ rule: "no-nested-ternary", mode: "full-file", files: ["**/*.ts"], ignores: [] }],
        parameters: { files: ["**/*.ts"], ignores: [], limit: 4 },
      }, null, 2),
    },
    async ({ repoRoot }) => {
      const beforeStatus = git(repoRoot, "status", "--porcelain");
      const beforePkg = await readFile(path.join(repoRoot, "package.json"));
      const beforeLock = await readFile(path.join(repoRoot, "pnpm-lock.yaml"));

      const identityBefore = (await runChecks(defaultRunOptions(repoRoot, { checks: ["expressions"] }))).snapshot.targetIdentity;

      await withTempDir("t2-resolve-log-", async (logDir) => {
        const logPath = path.join(logDir, "resolved.txt");
        await wrapTsc(
          repoRoot,
          [
            'const fs = require("node:fs");',
            `fs.writeFileSync(${JSON.stringify(logPath)}, require.resolve("typescript/lib/typescript.js"));`,
          ].join("\n")
        );
        const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }));
        assert.equal(res.status, 0, res.stderr);
        assertRunReport(parseCliJson(res), "pass");

        const resolvedTs = realpathSync(readFileSync(logPath, "utf8").trim());
        assert.ok(resolvedTs.startsWith(path.join(realpathSync(repoRoot), "node_modules", "typescript") + path.sep));
        assert.equal(resolvedTs.startsWith(realpathSync(packageRoot) + path.sep), false);
      });

      // Composite build artifacts exist and are .gitignore'd (git status & targetIdentity unchanged)
      assert.equal(existsSync(path.join(repoRoot, ".cache/build.tsbuildinfo")), true);
      assert.equal(existsSync(path.join(repoRoot, "dist")), true);
      assert.equal(git(repoRoot, "status", "--porcelain"), beforeStatus);
      assert.deepEqual(await readFile(path.join(repoRoot, "package.json")), beforePkg);
      assert.deepEqual(await readFile(path.join(repoRoot, "pnpm-lock.yaml")), beforeLock);

      // Plant violating .gitignore'd generated file; expressions/parameters must never read it
      await applyFiles(repoRoot, {
        "dist/generated-bad.ts": [
          "export const bad = (a: boolean, b: boolean) => a ? 1 : b ? 2 : 3;",
          "export function six(a: number, b: number, c: number, d: number, e: number, f: number) { return a + b + c + d + e + f; }",
          "",
        ].join("\n"),
      });
      const exprParamReport = await runChecks(defaultRunOptions(repoRoot, { checks: ["expressions", "parameters"] }));
      assertRunReport(exprParamReport, "pass");
      assert.equal(exprParamReport.snapshot.targetIdentity, identityBefore);

      // Removing consumer node_modules/typescript must fail closed with DEPENDENCY_PREPARATION_FAILED (no harness fallback)
      await rm(path.join(repoRoot, "node_modules/typescript"), { recursive: true, force: true });
      const missingRes = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }));
      assert.equal(missingRes.status, 2, missingRes.stderr);
      const missingReport = parseCliJson(missingRes);
      assertRunReport(missingReport, "tool-error");
      assert.ok(allDiagnostics(missingReport).some((d) => d.code === "DEPENDENCY_PREPARATION_FAILED"));
    }
  );
});

test("P0B-03 supports Monorepo workspace with subpackage typescript, ignored dist/generated types, --noEmit, and blocks escapes", async () => {
  await withConsumerRepo(
    {
      ".gitignore": "node_modules/\ndist/\n.cache/\npackages/db/src/generated/\n*.tsbuildinfo\n",
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
      "package.json": JSON.stringify({
        name: "monorepo-fixture",
        private: true,
        type: "module",
        dependencies: {
          "@mono/shared": "workspace:*",
        },
      }, null, 2),
      "packages/shared/package.json": JSON.stringify({
        name: "@mono/shared",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            default: "./dist/index.js",
          },
        },
      }, null, 2),
      "packages/app/package.json": JSON.stringify({
        name: "@mono/app",
        version: "1.0.0",
        type: "module",
        dependencies: {
          "@mono/shared": "workspace:*",
          "@mono/db": "workspace:*",
        },
        devDependencies: {
          typescript: "5.9.3",
        },
      }, null, 2),
      "packages/app/tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          outDir: "./dist",
          rootDir: "./src",
          baseUrl: ".",
          paths: {
            "@mono/shared": ["../shared/dist/index.d.ts"],
            "@mono/db-client": ["../db/src/generated/client.d.ts"],
          },
        },
        include: ["src/**/*.ts"],
      }, null, 2),
      "packages/app/src/index.ts": [
        'import { sharedValue } from "@mono/shared";',
        'import type { GeneratedClient } from "@mono/db-client";',
        'import type { PrismaUser } from "@prisma/client";',
        "export function describe(client: GeneratedClient, user: PrismaUser): string {",
        "  return `${sharedValue}:${client.name}:${user.id}`;",
        "}",
        "",
      ].join("\n"),
      "quality-policy.json": JSON.stringify({
        version: 1,
        typecheck: {
          baseline: null,
          timeoutMs: 60_000,
          scopes: {
            app: ["-p", "packages/app/tsconfig.json", "--noEmit"],
          },
        },
        expressions: [],
        parameters: null,
      }, null, 2),
    },
    async ({ repoRoot, headSha }) => {
      // Confirm NO root node_modules/typescript exists
      assert.equal(existsSync(path.join(repoRoot, "node_modules")), false);

      // Patch subpackage TypeScript version to 5.9.3
      const manifestPath = path.join(repoRoot, "packages/app/node_modules/typescript/package.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      manifest.version = "5.9.3";
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2));

      // Create .gitignore'd pre-built workspace dist + generated DB/Prisma types
      await applyFiles(repoRoot, {
        "packages/shared/dist/index.d.ts": "export declare const sharedValue: string;\n",
        "packages/shared/dist/index.js": 'export const sharedValue = "ok";\n',
        "packages/db/src/generated/client.d.ts": "export interface GeneratedClient { name: string; }\n",
        "packages/app/node_modules/@prisma/client/package.json": JSON.stringify({ name: "@prisma/client", types: "./index.d.ts" }),
        "packages/app/node_modules/@prisma/client/index.d.ts": "export interface PrismaUser { id: string; }\n",
      });

      // Worktree passes and does not emit packages/app/dist
      const wtCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }));
      assert.equal(wtCli.status, 0, wtCli.stderr);
      assertRunReport(parseCliJson(wtCli), "pass");
      assert.equal(existsSync(path.join(repoRoot, "packages/app/dist")), false);

      // Clean commit target also passes
      const commitCli = await runCliAsync(defaultCliArgs(repoRoot, { target: headSha, base: headSha, scopes: ["app"] }));
      assert.equal(commitCli.status, 0, commitCli.stderr);
      assertRunReport(parseCliJson(commitCli), "pass");
      assert.equal(existsSync(path.join(repoRoot, "packages/app/dist")), false);

      // Replace subpackage typescript with an escaping symlink -> exit 2
      await withTempDir("t2-outside-mono-ts-", async (outsideDir) => {
        const outsideTs = path.join(outsideDir, "typescript");
        await cp(testTypescript, outsideTs, { recursive: true, dereference: true });
        await rm(path.join(repoRoot, "packages/app/node_modules/typescript"), { recursive: true, force: true });
        await symlink(outsideTs, path.join(repoRoot, "packages/app/node_modules/typescript"));

        const escapeCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }));
        assert.equal(escapeCli.status, 2, escapeCli.stderr);
        const escapeReport = parseCliJson(escapeCli);
        assertRunReport(escapeReport, "tool-error");
        assert.ok(allDiagnostics(escapeReport).some((d) => ["DEPENDENCY_PREPARATION_FAILED", "CONFIG_ERROR"].includes(d.code)));
      });
    },
    { copyTypescript: true, tsDest: "packages/app/node_modules/typescript" }
  );
});
