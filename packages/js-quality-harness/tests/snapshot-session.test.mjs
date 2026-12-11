import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync, watch } from "node:fs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runChecks } from "../src/run-checks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const cliPath = path.join(packageRoot, "src", "cli.mjs");
const templateRoot = path.join(here, "fixtures", "snapshot");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Snapshot Test",
  GIT_AUTHOR_EMAIL: "snapshot-test@example.com",
  GIT_COMMITTER_NAME: "Snapshot Test",
  GIT_COMMITTER_EMAIL: "snapshot-test@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

const PNPM_OFFLINE_ENV = {
  ...process.env,
  COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  COREPACK_ENABLE_NETWORK: "0",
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
    return fn({ repoRoot, headSha });
  });
}

function runCliAsync(args, { cwd = packageRoot, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: { ...PNPM_OFFLINE_ENV, ...env },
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

function defaultRunOptions(repoRoot, overrides = {}) {
  return {
    repoRoot,
    target: "worktree",
    policyPath: "quality-policy.json",
    checks: ["typecheck"],
    scopes: ["all"],
    prepareDependencies: "offline-install",
    ...overrides,
  };
}

function defaultCliArgs(repoRoot, overrides = {}) {
  const args = [
    "--repo", repoRoot,
    "--target", overrides.target ?? "worktree",
    "--policy", overrides.policyPath ?? "quality-policy.json",
    "--checks", (overrides.checks ?? ["typecheck"]).join(","),
    "--prepare-dependencies", overrides.prepareDependencies ?? "offline-install",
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

async function runCliWithDisposableObserver(args, { cwd = packageRoot, predicate, onMatch }) {
  return withTempDir("t2-isolated-tmp-", async (rawTmp) => {
    const isolatedTmp = realpathSync(rawTmp);
    const seenDirs = new Set();
    let matched = false;
    let observerError = null;
    let watcher;
    let pollTimer;

    const scan = () => {
      try {
        for (const name of readdirSync(isolatedTmp)) {
          const child = path.join(isolatedTmp, name);
          seenDirs.add(child);
          if (!matched && predicate(child)) {
            matched = true;
            onMatch(child);
          }
        }
      } catch (err) {
        if (!observerError) observerError = err;
      }
    };

    watcher = watch(isolatedTmp, () => scan());
    pollTimer = setInterval(scan, 10);

    try {
      const cliResult = await runCliAsync(args, {
        cwd,
        env: { TMPDIR: isolatedTmp },
      });
      scan();
      if (observerError) throw observerError;
      return {
        cliResult,
        isolatedTmp,
        seenDirs: [...seenDirs],
        matched,
        remainingEntries: readdirSync(isolatedTmp),
      };
    } finally {
      clearInterval(pollTimer);
      watcher.close();
    }
  });
}

test("T2-01 inspects index, worktree, and commit targets independently under partial staging", async () => {
  await withConsumerRepo(async ({ repoRoot, headSha }) => {
    const pkgExport = await import("@tauruswood/js-quality-harness");
    assert.equal(pkgExport.runChecks, runChecks);

    // Stage a type error in index while keeping worktree clean
    await writeFile(path.join(repoRoot, "src/app.ts"), 'export const greeting: number = "staged-bad";\n');
    git(repoRoot, "add", "src/app.ts");
    await writeFile(path.join(repoRoot, "src/app.ts"), 'import { greet } from "@alias/helper.js";\nexport const greeting: string = greet("clean");\n');

    const indexCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "index" }), { cwd: repoRoot });
    assert.equal(indexCli.status, 1);
    const indexReport = parseCliJson(indexCli);
    assertRunReport(indexReport, "violation");
    assert.equal(indexReport.snapshot.baseRevision, headSha);
    assert.ok(indexReport.checks[0].diagnostics.some((d) => d.code === "TS2322" && d.path === "src/app.ts"));

    const worktreeReport = await runChecks(defaultRunOptions(repoRoot, { target: "worktree" }));
    assertRunReport(worktreeReport, "pass");
    assert.equal(worktreeReport.snapshot.baseRevision, headSha);

    const worktreeCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }), { cwd: repoRoot });
    assert.equal(worktreeCli.status, 0);
    assertRunReport(parseCliJson(worktreeCli), "pass");

    // Flip: clean index, broken worktree
    git(repoRoot, "add", "src/app.ts");
    await writeFile(path.join(repoRoot, "src/app.ts"), 'export const greeting: number = "worktree-bad";\n');

    const cleanIndexReport = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
    assertRunReport(cleanIndexReport, "pass");

    const dirtyWorktreeCli = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }), { cwd: repoRoot });
    assert.equal(dirtyWorktreeCli.status, 1);
    const dirtyWorktreeReport = parseCliJson(dirtyWorktreeCli);
    assertRunReport(dirtyWorktreeReport, "violation");
    assert.ok(dirtyWorktreeReport.checks[0].diagnostics.some((d) => d.code === "TS2322" && d.path === "src/app.ts"));

    // Commit target vs explicit base ignores dirty index/worktree
    git(repoRoot, "add", "src/app.ts");
    git(repoRoot, "commit", "-m", "commit with type error");
    const badCommit = git(repoRoot, "rev-parse", "HEAD");

    await writeFile(path.join(repoRoot, "src/app.ts"), 'import { greet } from "@alias/helper.js";\nexport const greeting: string = greet("fixed-in-c3");\n');
    git(repoRoot, "add", "src/app.ts");
    git(repoRoot, "commit", "-m", "fixed commit");
    const goodCommit = git(repoRoot, "rev-parse", "HEAD");

    // Make both index and worktree dirty to prove commit mode ignores them
    await writeFile(path.join(repoRoot, "src/app.ts"), 'export const greeting: number = "staged-noise";\n');
    git(repoRoot, "add", "src/app.ts");
    await writeFile(path.join(repoRoot, "src/app.ts"), 'export const greeting: number = "worktree-noise";\n');

    const badCommitReport = await runChecks(defaultRunOptions(repoRoot, { target: badCommit, base: headSha }));
    assertRunReport(badCommitReport, "violation");
    assert.equal(badCommitReport.snapshot.baseRevision, headSha);
    assert.ok(badCommitReport.checks[0].diagnostics.some((d) => d.code === "TS2322"));

    const goodCommitReport = await runChecks(defaultRunOptions(repoRoot, { target: goodCommit, base: badCommit }));
    assertRunReport(goodCommitReport, "pass");
    assert.equal(goodCommitReport.snapshot.baseRevision, badCommit);
  });
});

test("T2-02 reads policy, tsconfig, baseline, and path aliases strictly from the selected snapshot", async () => {
  await withConsumerRepo(async ({ repoRoot }) => {
    // Stage a distinct policy, tsconfig, baseline, and clean alias target in index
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
        expressions: [],
        parameters: null,
      }, null, 2),
      "quality-policy.json": JSON.stringify({
        version: 1,
        typecheck: {
          baseline: "scripts/staged-baseline.txt",
          timeoutMs: 60_000,
          scopes: { app: ["-p", "tsconfig.staged.json"] },
        },
        expressions: [],
        parameters: null,
      }, null, 2),
    });
    git(repoRoot, "add", "-A");

    // Mutate worktree so all four artifacts diverge and staged-only files disappear from worktree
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
        expressions: [],
        parameters: null,
      }, null, 2),
    });

    const indexReport = await runChecks(defaultRunOptions(repoRoot, { target: "index", scopes: ["app"] }));
    assertRunReport(indexReport, "pass");

    const worktreeReport = await runChecks(defaultRunOptions(repoRoot, { target: "worktree", scopes: ["app"] }));
    assertRunReport(worktreeReport, "violation");
    assert.ok(worktreeReport.checks[0].diagnostics.some((d) => d.code === "TS2322"));
    assert.notEqual(indexReport.snapshot.policyHash, worktreeReport.snapshot.policyHash);
    assert.notEqual(indexReport.snapshot.targetIdentity, worktreeReport.snapshot.targetIdentity);

    // Policy staged only in index must succeed in index mode and fail closed in worktree mode
    const stagedOnlyPolicyIndex = await runChecks(
      defaultRunOptions(repoRoot, { target: "index", policyPath: "quality-policy.staged.json", scopes: ["staged"] })
    );
    assertRunReport(stagedOnlyPolicyIndex, "pass");

    const stagedOnlyPolicyWorktree = await runChecks(
      defaultRunOptions(repoRoot, { target: "worktree", policyPath: "quality-policy.staged.json", scopes: ["staged"] })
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
      // Remove committed broken file in worktree, add space/non-ASCII path, valid internal symlink, binary asset, and rename test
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
        // Ignored artifacts must not be captured or fail in worktree mode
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

      // Index still retains obsolete-err.ts so index mode reports TS2322
      const indexBeforeStage = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
      assertRunReport(indexBeforeStage, "violation");
      assert.ok(indexBeforeStage.checks[0].diagnostics.some((d) => d.path === "src/obsolete-err.ts"));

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

      // Staging everything makes index and worktree identities identical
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
    });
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

test("T2-04 keeps targetIdentity stable on index stat refresh and returns INPUT_CHANGED when input mutates mid-run", async () => {
  await withConsumerRepo(async ({ repoRoot }) => {
    const first = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
    assertRunReport(first, "pass");

    const future = new Date(Date.now() + 5_000);
    await utimes(path.join(repoRoot, "src/app.ts"), future, future);
    git(repoRoot, "update-index", "--really-refresh");

    const second = await runChecks(defaultRunOptions(repoRoot, { target: "index" }));
    assertRunReport(second, "pass");
    assert.equal(second.snapshot.targetIdentity, first.snapshot.targetIdentity);

    // Mid-run mutation in worktree mode
    const worktreeMutation = await runCliWithDisposableObserver(
      defaultCliArgs(repoRoot, { target: "worktree" }),
      {
        predicate: (childDir) => existsSync(path.join(childDir, "node_modules", "typescript", "lib", "typescript.js")),
        onMatch: () => {
          execFileSync("node", [
            "-e",
            `require("node:fs").appendFileSync(${JSON.stringify(path.join(repoRoot, "src/app.ts"))}, "\\nexport const mutated = 1;\\n")`,
          ]);
        },
      }
    );
    assert.equal(worktreeMutation.matched, true, "observer must trigger while disposable tree exists");
    assert.equal(worktreeMutation.cliResult.status, 2);
    const wtMutReport = parseCliJson(worktreeMutation.cliResult);
    assertRunReport(wtMutReport, "tool-error");
    assert.ok(wtMutReport.diagnostics.some((d) => d.code === "INPUT_CHANGED"));
    assert.deepEqual(worktreeMutation.remainingEntries, []);

    // Reset worktree and test mid-run mutation in index mode
    git(repoRoot, "checkout", "--", "src/app.ts");
    const indexMutation = await runCliWithDisposableObserver(
      defaultCliArgs(repoRoot, { target: "index" }),
      {
        predicate: (childDir) => existsSync(path.join(childDir, "node_modules", "typescript", "lib", "typescript.js")),
        onMatch: () => {
          execFileSync("node", [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(path.join(repoRoot, "src/staged-mid-run.ts"))}, "export const mid = 1;\\n")`,
          ]);
          git(repoRoot, "add", "src/staged-mid-run.ts");
        },
      }
    );
    assert.equal(indexMutation.matched, true, "observer must trigger while disposable tree exists");
    assert.equal(indexMutation.cliResult.status, 2);
    const idxMutReport = parseCliJson(indexMutation.cliResult);
    assertRunReport(idxMutReport, "tool-error");
    assert.ok(idxMutReport.diagnostics.some((d) => d.code === "INPUT_CHANGED"));
    assert.deepEqual(indexMutation.remainingEntries, []);
  });
});

test("T2-05 fails closed with exit 2 on invalid args/policy, Git edge states, missing cache/lock, unsupported layouts, and skipped lifecycle scripts", async () => {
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
  });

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

  // Missing offline tarball in store + poison repoRoot node_modules must fail closed with no fallback
  const uncachedLock = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    devDependencies:
      '@tauruswood/uncached-offline-fixture':
        specifier: 0.0.0-offline-missing
        version: 0.0.0-offline-missing
      typescript:
        specifier: 5.5.4
        version: 5.5.4

packages:

  '@tauruswood/uncached-offline-fixture@0.0.0-offline-missing':
    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}

  typescript@5.5.4:
    resolution: {integrity: sha512-Mtq29sKDAEYP7aljRgtPOpTvOfbwRWlS6dPRzwjdE+C0R4brX/GUyhHSecbHMFLNBLcJIPt9nl9yG5TZ1weH+Q==}
    engines: {node: '>=14.17'}
    hasBin: true

snapshots:

  '@tauruswood/uncached-offline-fixture@0.0.0-offline-missing': {}

  typescript@5.5.4: {}
`;
  await withConsumerRepo(
    {
      "package.json": JSON.stringify({
        name: "snapshot-consumer-fixture",
        private: true,
        type: "module",
        packageManager: "pnpm@10.6.5",
        devDependencies: {
          typescript: "5.5.4",
          "@tauruswood/uncached-offline-fixture": "0.0.0-offline-missing",
        },
      }, null, 2),
      "pnpm-lock.yaml": uncachedLock,
    },
    async ({ repoRoot }) => {
      // Untracked local node_modules must never be used as a fallback
      await applyFiles(repoRoot, {
        "node_modules/typescript/package.json": '{"name":"typescript","version":"5.5.4"}\n',
        "node_modules/typescript/bin/tsc": "#!/usr/bin/env node\nprocess.exit(0);\n",
      });
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }));
      assert.equal(res.status, 2);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error", { expectSnapshot: false });
      assert.ok(report.diagnostics.some((d) => d.code === "DEPENDENCY_PREPARATION_FAILED"));
    }
  );

  // Broken lockfile
  await withConsumerRepo(
    {
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      typescript:\n        specifier: 9.9.9\n        version: 9.9.9\n",
    },
    async ({ repoRoot }) => {
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }));
      assert.equal(res.status, 2);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error", { expectSnapshot: false });
      assert.ok(report.diagnostics.some((d) => d.code === "DEPENDENCY_PREPARATION_FAILED"));
    }
  );

  // Unsupported dependency layouts
  const unsupportedLayouts = [
    ["pnpm-workspace.yaml", { "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n" }],
    ["workspace protocol", { "package.json": JSON.stringify({ name: "x", private: true, packageManager: "pnpm@10.6.5", devDependencies: { typescript: "5.5.4", localpkg: "workspace:*" } }, null, 2) }],
    ["link protocol", { "package.json": JSON.stringify({ name: "x", private: true, packageManager: "pnpm@10.6.5", devDependencies: { typescript: "5.5.4", localpkg: "link:../other" } }, null, 2) }],
    ["file protocol", { "package.json": JSON.stringify({ name: "x", private: true, packageManager: "pnpm@10.6.5", devDependencies: { typescript: "5.5.4", localpkg: "file:../other" } }, null, 2) }],
    ["pnpmfile hook", { ".pnpmfile.cjs": "module.exports = { hooks: {} };\n" }],
    ["external modules-dir", { ".npmrc": "modules-dir=../external-modules\n" }],
  ];
  for (const [label, files] of unsupportedLayouts) {
    await withConsumerRepo(files, async ({ repoRoot }) => {
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree" }));
      assert.equal(res.status, 2, label);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error", { expectSnapshot: false });
      assert.ok(report.diagnostics.some((d) => d.code === "UNSUPPORTED_DEPENDENCY_LAYOUT"), label);
    });
  }

  // Lifecycle-required missing build artifact (--ignore-scripts does not execute prepare)
  await withConsumerRepo(
    {
      "package.json": JSON.stringify({
        name: "snapshot-consumer-fixture",
        private: true,
        type: "module",
        packageManager: "pnpm@10.6.5",
        scripts: {
          prepare: "node scripts/gen.mjs",
        },
        devDependencies: {
          typescript: "5.5.4",
        },
      }, null, 2),
      "scripts/gen.mjs": [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync("src/generated.ts", "export const generated = 1;\\n");',
        'writeFileSync(".prepare-executed", "yes\\n");',
      ].join("\n") + "\n",
      "tsconfig.app.json": JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
        },
        files: ["src/app.ts", "src/generated.ts"],
      }, null, 2),
    },
    async ({ repoRoot }) => {
      const res = await runCliAsync(defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }));
      assert.equal(res.status, 2);
      const report = parseCliJson(res);
      assertRunReport(report, "tool-error", { expectSnapshot: false });
      assert.equal(existsSync(path.join(repoRoot, "src/generated.ts")), false);
      assert.equal(existsSync(path.join(repoRoot, ".prepare-executed")), false);
    }
  );

  // Invalid CLI / RunOptions / policy inputs
  await withConsumerRepo(async ({ repoRoot }) => {
    const invalidCliCases = [
      ["missing repo", ["--target", "worktree", "--policy", "quality-policy.json", "--checks", "typecheck", "--prepare-dependencies", "offline-install", "--format", "json"]],
      ["unknown flag", [...defaultCliArgs(repoRoot), "--update-baseline"]],
      ["none with typecheck", defaultCliArgs(repoRoot, { prepareDependencies: "none" })],
      ["non-default scopes without typecheck", defaultCliArgs(repoRoot, { checks: ["expressions"], scopes: ["app"], prepareDependencies: "none" })],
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
    }

    // Invalid JSON in policy file
    await writeFile(path.join(repoRoot, "quality-policy.json"), "{ invalid json");
    const badPolicyRes = await runCliAsync(defaultCliArgs(repoRoot));
    assert.equal(badPolicyRes.status, 2);
    const badPolicyReport = parseCliJson(badPolicyRes);
    assertRunReport(badPolicyReport, "tool-error", { expectSnapshot: false });
    assert.ok(badPolicyReport.diagnostics.some((d) => d.code === "INVALID_POLICY"));
  });

  // Wrong packageManager version
  await withConsumerRepo(
    {
      "package.json": JSON.stringify({
        name: "snapshot-consumer-fixture",
        private: true,
        type: "module",
        packageManager: "pnpm@9.0.0",
        devDependencies: { typescript: "5.5.4" },
      }, null, 2),
    },
    async ({ repoRoot }) => {
      const res = await runCliAsync(defaultCliArgs(repoRoot));
      assert.equal(res.status, 2);
      assertRunReport(parseCliJson(res), "tool-error", { expectSnapshot: false });
    }
  );
});

test("T2-06 shares one session across scopes, rejects unimplemented checks, overrides pass on cleanup failure, and preserves repoRoot", async () => {
  await withConsumerRepo(
    {
      "assets/locked/keep.txt": "keep-me\n",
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

      // Multi-scope session shares one disposable root and matches 'all' identity & policyHash
      const multiObserved = await runCliWithDisposableObserver(
        defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app", "test"] }),
        {
          predicate: (childDir) => existsSync(path.join(childDir, "node_modules", "typescript", "lib", "typescript.js")),
          onMatch: () => {},
        }
      );
      assert.equal(multiObserved.cliResult.status, 0);
      const multiReport = parseCliJson(multiObserved.cliResult);
      assertRunReport(multiReport, "pass");
      assert.equal(multiObserved.seenDirs.length, 1, "dependencies must be prepared once in a single disposable session dir");
      assert.deepEqual(multiObserved.remainingEntries, []);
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

      // Unimplemented checks fail closed with UNSUPPORTED_CHECK / exit 2 before their module exists,
      // and must pass cleanly on this fixture once implemented in T3/T4.
      const hasExpressions = existsSync(path.join(packageRoot, "src", "expressions", "check-expressions.mjs"));
      const hasParameters = existsSync(path.join(packageRoot, "src", "parameters", "check-parameters.mjs"));
      for (const [checks, prep, isSupported] of [
        [["expressions"], "none", hasExpressions],
        [["parameters"], "none", hasParameters],
        [["typecheck", "expressions"], "offline-install", hasExpressions],
      ]) {
        const res = await runCliAsync(defaultCliArgs(repoRoot, { checks, prepareDependencies: prep }));
        const report = parseCliJson(res);
        if (!isSupported) {
          assert.equal(res.status, 2, checks.join(","));
          assertRunReport(report, "tool-error", { expectSnapshot: false });
          const allDiags = [...report.diagnostics, ...report.checks.flatMap((c) => c.diagnostics)];
          assert.ok(allDiags.some((d) => d.code === "UNSUPPORTED_CHECK"), checks.join(","));
        } else {
          assert.equal(res.status, 0, checks.join(","));
          assertRunReport(report, "pass");
        }
      }

      // Cleanup failure overrides pass to CLEANUP_FAILED / exit 2
      const cleanupFailure = await runCliWithDisposableObserver(
        defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }),
        {
          predicate: (childDir) =>
            existsSync(path.join(childDir, "node_modules", "typescript", "lib", "typescript.js")) &&
            existsSync(path.join(childDir, "assets", "locked", "keep.txt")),
          onMatch: (childDir) => {
            chmodSync(path.join(childDir, "assets", "locked"), 0o555);
          },
        }
      );
      assert.equal(cleanupFailure.matched, true, "observer must chmod disposable subdir mid-run");
      assert.equal(cleanupFailure.cliResult.status, 2);
      const cleanupReport = parseCliJson(cleanupFailure.cliResult);
      assertRunReport(cleanupReport, "tool-error");
      assert.ok(cleanupReport.diagnostics.some((d) => d.code === "CLEANUP_FAILED"));

      // Original repoRoot files, absence of node_modules, and git index remain untouched
      assert.equal(existsSync(path.join(repoRoot, "node_modules")), false);
      assert.equal(git(repoRoot, "status", "--porcelain"), beforeStatus);
      assert.equal(git(repoRoot, "ls-files", "--stage"), beforeStage);
      assert.deepEqual(await readFile(path.join(repoRoot, "package.json")), beforePkg);
      assert.deepEqual(await readFile(path.join(repoRoot, "pnpm-lock.yaml")), beforeLock);
    }
  );
});

test("T2-07 isolates composite build artifacts and consumer typescript resolution to the disposable tree", async () => {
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
    },
    async ({ repoRoot }) => {
      // Plant an untracked poison node_modules/typescript in repoRoot to ensure isolation
      await applyFiles(repoRoot, {
        "node_modules/typescript/package.json": '{"name":"typescript","version":"0.0.0-poison"}\n',
        "node_modules/typescript/bin/tsc": '#!/usr/bin/env node\nprocess.stderr.write("POISON_REPO_ROOT\\n");\nprocess.exit(3);\n',
      });

      const beforePkg = await readFile(path.join(repoRoot, "package.json"));
      const beforeLock = await readFile(path.join(repoRoot, "pnpm-lock.yaml"));
      const beforeStatus = git(repoRoot, "status", "--porcelain");

      let observedTsRealpath = null;
      let observedDisposableRoot = null;
      let disposablePkg = null;
      let disposableLock = null;

      const observed = await runCliWithDisposableObserver(
        defaultCliArgs(repoRoot, { target: "worktree", scopes: ["app"] }),
        {
          predicate: (childDir) => existsSync(path.join(childDir, "node_modules", "typescript", "lib", "typescript.js")),
          onMatch: (childDir) => {
            observedDisposableRoot = realpathSync(childDir);
            observedTsRealpath = realpathSync(path.join(childDir, "node_modules", "typescript", "lib", "typescript.js"));
            disposablePkg = readFileSync(path.join(childDir, "package.json"));
            disposableLock = readFileSync(path.join(childDir, "pnpm-lock.yaml"));
          },
        }
      );

      assert.equal(observed.cliResult.status, 0);
      assertRunReport(parseCliJson(observed.cliResult), "pass");
      assert.equal(observed.matched, true, "disposable node_modules/typescript must be observable during run");

      assert.ok(observedTsRealpath.startsWith(path.join(observedDisposableRoot, "node_modules") + path.sep));
      assert.equal(observedTsRealpath.startsWith(realpathSync(repoRoot) + path.sep), false);
      assert.equal(observedTsRealpath.startsWith(realpathSync(packageRoot) + path.sep), false);

      assert.deepEqual(disposablePkg, beforePkg);
      assert.deepEqual(disposableLock, beforeLock);
      assert.deepEqual(await readFile(path.join(repoRoot, "package.json")), beforePkg);
      assert.deepEqual(await readFile(path.join(repoRoot, "pnpm-lock.yaml")), beforeLock);
      assert.equal(git(repoRoot, "status", "--porcelain"), beforeStatus);

      assert.equal(existsSync(path.join(repoRoot, ".cache")), false);
      assert.equal(existsSync(path.join(repoRoot, "dist")), false);
      assert.deepEqual(observed.remainingEntries, [], "disposable tree and composite build artifacts must be removed");
    }
  );
});
