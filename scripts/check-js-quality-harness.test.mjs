import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const cliPath = path.join(repoRoot, "skills/js-quality-harness/scripts/cli.mjs");

function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
  });
}

async function withTempRepo(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "js-quality-harness-lite-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeFakeTool(dir, name, version, binRel, scriptBody) {
  const pkgDir = path.join(dir, "node_modules", name);
  const binPath = path.join(pkgDir, binRel);
  await mkdir(path.dirname(binPath), { recursive: true });
  await writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name, version, bin: { [name === "typescript" ? "tsc" : name]: binRel } })
  );
  await writeFile(binPath, scriptBody);
  if (name === "typescript") {
    const libPath = path.join(pkgDir, "lib/typescript.js");
    await mkdir(path.dirname(libPath), { recursive: true });
    await writeFile(
      libPath,
      `import fs from "node:fs";
export default {
  sys: { readFile: (p) => fs.readFileSync(p, "utf8") },
  flattenDiagnosticMessageText: (msg) => String(msg),
  readConfigFile: (filePath, readFile) => {
    try {
      const stripped = readFile(filePath).replace(/\\/\\*[\\s\\S]*?\\*\\/|\\/\\/.*$/gm, "");
      return { config: JSON.parse(stripped) };
    } catch (error) {
      return { error: { messageText: error.message } };
    }
  },
};
`
    );
  }
}

test("fails closed with MISSING_DEPENDENCY and pnpm hint when eslint/typescript are absent", async () => {
  await withTempRepo(async (dir) => {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "demo", packageManager: "pnpm@10.6.5" }));
    await writeFile(path.join(dir, "eslint.config.mjs"), "export default [];\n");
    await writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));

    const res = runCli(["--repo", dir]);
    assert.equal(res.status, 2);
    const report = JSON.parse(res.stdout);
    assert.equal(report.outcome, "tool-error");
    assert.equal(report.summary.toolErrors, 2);
    assert.equal(report.checks.find((c) => c.id === "eslint").diagnostics[0].code, "MISSING_DEPENDENCY");
    assert.match(report.checks.find((c) => c.id === "eslint").diagnostics[0].hint, /pnpm install/);
    assert.equal(report.checks.find((c) => c.id === "typecheck").diagnostics[0].code, "MISSING_DEPENDENCY");
    assert.match(report.checks.find((c) => c.id === "typecheck").diagnostics[0].hint, /pnpm install/);
  });
});

test("fails closed with CONFIG_ERROR when eslint config file is missing", async () => {
  await withTempRepo(async (dir) => {
    await writeFakeTool(dir, "eslint", "9.0.0", "bin/eslint.js", "process.stdout.write('[]');\n");
    const res = runCli(["--repo", dir, "--checks", "eslint"]);
    assert.equal(res.status, 2);
    const report = JSON.parse(res.stdout);
    assert.equal(report.checks[0].diagnostics[0].code, "CONFIG_ERROR");
  });
});

test("rejects consumer tool symlink escaping repository root", async () => {
  await withTempRepo(async (outer) => {
    const repo = path.join(outer, "consumer");
    const escapedPkg = path.join(outer, "outside-eslint");
    await mkdir(path.join(repo, "node_modules"), { recursive: true });
    await mkdir(path.join(escapedPkg, "bin"), { recursive: true });
    await writeFile(path.join(escapedPkg, "package.json"), JSON.stringify({ name: "eslint", version: "9.0.0", bin: "bin/eslint.js" }));
    await writeFile(path.join(escapedPkg, "bin/eslint.js"), "process.stdout.write('[]');\n");
    await symlink(escapedPkg, path.join(repo, "node_modules/eslint"));
    await writeFile(path.join(repo, "eslint.config.mjs"), "export default [];\n");

    const res = runCli(["--repo", repo, "--checks", "eslint"]);
    assert.equal(res.status, 2);
    const report = JSON.parse(res.stdout);
    assert.equal(report.checks[0].diagnostics[0].code, "CONFIG_ERROR");
    assert.match(report.checks[0].diagnostics[0].message, /outside the repository root/);
  });
});

test("summarizes eslint pass, violations, maxWarnings, and syntax/fatal errors", async () => {
  await withTempRepo(async (dir) => {
    await mkdir(path.join(dir, "src"), { recursive: true });
    await writeFile(path.join(dir, "src/a.ts"), "export const a = 1;\n");
    await writeFile(path.join(dir, "eslint.config.mjs"), "export default [];\n");
    const fakeEslint = `
      const mode = process.env.MODE;
      const file = ${JSON.stringify(path.join(dir, "src/a.ts"))};
      if (mode === "pass") {
        process.stdout.write(JSON.stringify([{ filePath: file, messages: [] }]));
      } else if (mode === "error") {
        process.stdout.write(JSON.stringify([{
          filePath: file,
          messages: [{ ruleId: "no-unused-vars", severity: 2, message: "x is unused", line: 2, column: 7, endLine: 2, endColumn: 8 }]
        }]));
        process.exit(1);
      } else if (mode === "maxwarn") {
        process.stdout.write(JSON.stringify([{
          filePath: file,
          messages: [{ ruleId: "no-console", severity: 1, message: "Unexpected console", line: 1, column: 1 }]
        }]));
        process.exit(1);
      } else if (mode === "fatal") {
        process.stdout.write(JSON.stringify([{
          filePath: file,
          messages: [{ fatal: true, severity: 2, message: "Parsing error", line: 1, column: 1 }]
        }]));
        process.exit(1);
      } else if (mode === "configfail") {
        process.stderr.write("ESLint config invalid");
        process.exit(2);
      }
    `;
    await writeFakeTool(dir, "eslint", "10.13.0", "bin/eslint.js", fakeEslint);

    let res = spawnSync(process.execPath, [cliPath, "--repo", dir, "--checks", "eslint"], {
      env: { ...process.env, MODE: "pass" },
      encoding: "utf8",
    });
    assert.equal(res.status, 0);
    assert.equal(JSON.parse(res.stdout).outcome, "pass");

    res = spawnSync(process.execPath, [cliPath, "--repo", dir, "--checks", "eslint"], {
      env: { ...process.env, MODE: "error" },
      encoding: "utf8",
    });
    assert.equal(res.status, 1);
    const errReport = JSON.parse(res.stdout);
    assert.equal(errReport.summary.errors, 1);
    assert.equal(errReport.checks[0].diagnostics[0].path, "src/a.ts");
    assert.equal(errReport.checks[0].diagnostics[0].rule, "no-unused-vars");

    res = spawnSync(process.execPath, [cliPath, "--repo", dir, "--checks", "eslint", "--format", "text"], {
      env: { ...process.env, MODE: "maxwarn" },
      encoding: "utf8",
    });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /ESLINT_MAX_WARNINGS/);

    res = spawnSync(process.execPath, [cliPath, "--repo", dir, "--checks", "eslint"], {
      env: { ...process.env, MODE: "fatal" },
      encoding: "utf8",
    });
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).checks[0].diagnostics[0].code, "SYNTAX_ERROR");

    res = spawnSync(process.execPath, [cliPath, "--repo", dir, "--checks", "eslint"], {
      env: { ...process.env, MODE: "configfail" },
      encoding: "utf8",
    });
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).checks[0].diagnostics[0].code, "CONFIG_ERROR");
  });
});

test("supports typecheck auto-detection, read-only baseline, and rejects --update-baseline", async () => {
  await withTempRepo(async (dir) => {
    await writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({ references: [{ path: "./tsconfig.app.json" }] }));
    await writeFile(path.join(dir, "baseline.txt"), "src/old.ts(line 5): TS2322\n");
    await writeFile(
      path.join(dir, "quality-policy.json"),
      JSON.stringify({
        version: 1,
        eslint: null,
        typecheck: { baseline: "baseline.txt" },
      })
    );
    const fakeTsc = `
      const args = process.argv.slice(2);
      if (process.env.EXPECT_BUILD && args[0] !== "-b") {
        process.stderr.write("expected -b");
        process.exit(2);
      }
      if (process.env.MODE === "baseline-only") {
        process.stdout.write("src/old.ts(5,3): error TS2322: Type mismatch.\\n");
        process.exit(2);
      } else if (process.env.MODE === "new-error") {
        process.stdout.write("src/old.ts(5,3): error TS2322: Type mismatch.\\nsrc/new.ts(9,1): error TS2345: Bad arg.\\n");
        process.exit(2);
      } else if (process.env.MODE === "stderr") {
        process.stderr.write("fatal crash");
        process.exit(2);
      }
    `;
    await writeFakeTool(dir, "typescript", "5.5.4", "bin/tsc", fakeTsc);

    let res = spawnSync(
      process.execPath,
      [cliPath, "--repo", dir, "--policy", "quality-policy.json", "--checks", "typecheck"],
      { env: { ...process.env, MODE: "baseline-only", EXPECT_BUILD: "1" }, encoding: "utf8" }
    );
    assert.equal(res.status, 0);
    const baseReport = JSON.parse(res.stdout);
    assert.equal(baseReport.summary.baselineHits, 1);
    assert.equal(baseReport.summary.errors, 0);

    res = spawnSync(
      process.execPath,
      [cliPath, "--repo", dir, "--policy", "quality-policy.json", "--checks", "typecheck"],
      { env: { ...process.env, MODE: "new-error" }, encoding: "utf8" }
    );
    assert.equal(res.status, 1);
    const newReport = JSON.parse(res.stdout);
    assert.equal(newReport.summary.baselineHits, 1);
    assert.equal(newReport.summary.errors, 1);
    assert.equal(newReport.checks[0].diagnostics[0].code, "TS2345");

    res = spawnSync(
      process.execPath,
      [cliPath, "--repo", dir, "--policy", "quality-policy.json", "--checks", "typecheck"],
      { env: { ...process.env, MODE: "stderr" }, encoding: "utf8" }
    );
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).checks[0].diagnostics[0].code, "PROCESS_ERROR");

    res = runCli(["--repo", dir, "--update-baseline"]);
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).diagnostics[0].code, "INVALID_ARGUMENT");
  });
});

test("skips eslint cleanly with --changed when no JS/TS files changed", async () => {
  await withTempRepo(async (dir) => {
    await writeFile(path.join(dir, "eslint.config.mjs"), "export default [];\n");
    await writeFile(path.join(dir, "README.md"), "hello\n");
    await writeFakeTool(dir, "eslint", "9.0.0", "bin/eslint.js", "process.exit(99);\n");

    const init = spawnSync("git", ["init"], { cwd: dir });
    assert.equal(init.status, 0);
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
    spawnSync("git", ["add", "."], { cwd: dir });
    spawnSync("git", ["commit", "-m", "init"], { cwd: dir });
    await writeFile(path.join(dir, "README.md"), "updated\n");

    const res = runCli(["--repo", dir, "--checks", "eslint", "--changed"]);
    assert.equal(res.status, 0);
    const report = JSON.parse(res.stdout);
    assert.equal(report.checks[0].skipped, true);
    assert.equal(report.checks[0].filesExamined, 0);
  });
});

test("detects references in commented JSONC tsconfig via consumer TS API", async () => {
  await withTempRepo(async (dir) => {
    await writeFile(
      path.join(dir, "tsconfig.json"),
      `{\n  // solution config with comment\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }]\n}\n`
    );
    await writeFakeTool(
      dir,
      "typescript",
      "5.5.4",
      "bin/tsc",
      `const args = process.argv.slice(2);
       if (args[0] !== "-b") { process.stderr.write("expected -b, got " + args.join(" ")); process.exit(2); }
       process.stdout.write("");`
    );

    const res = runCli(["--repo", dir, "--checks", "typecheck"]);
    assert.equal(res.status, 0);
    assert.equal(JSON.parse(res.stdout).outcome, "pass");
  });
});

test("includes untracked JS/TS files when --changed is combined with --base HEAD", async () => {
  await withTempRepo(async (dir) => {
    await writeFile(path.join(dir, "eslint.config.mjs"), "export default [];\n");
    await writeFakeTool(
      dir,
      "eslint",
      "9.0.0",
      "bin/eslint.js",
      `const args = process.argv.slice(2);
       const targets = [];
       for (let i = 0; i < args.length; i++) {
         if (args[i] === "--format" || args[i] === "--config" || args[i] === "--max-warnings") { i++; continue; }
         targets.push(args[i]);
       }
       const results = targets.map((t) => ({ filePath: t, messages: [] }));
       process.stdout.write(JSON.stringify(results));`
    );

    const init = spawnSync("git", ["init"], { cwd: dir });
    assert.equal(init.status, 0);
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
    spawnSync("git", ["add", "."], { cwd: dir });
    spawnSync("git", ["commit", "-m", "init"], { cwd: dir });

    await writeFile(path.join(dir, "new-file.ts"), "export const x = 1;\n");

    const res = runCli(["--repo", dir, "--checks", "eslint", "--changed", "--base", "HEAD"]);
    assert.equal(res.status, 0);
    const report = JSON.parse(res.stdout);
    assert.equal(report.checks[0].skipped, false);
    assert.equal(report.checks[0].filesExamined, 1);
  });
});

test("rejects invalid eslint.maxWarnings values with INVALID_POLICY (exit 2)", async () => {
  await withTempRepo(async (dir) => {
    await writeFile(path.join(dir, "eslint.config.mjs"), "export default [];\n");
    await writeFile(
      path.join(dir, "quality-policy.json"),
      JSON.stringify({ version: 1, eslint: { maxWarnings: -1 }, typecheck: null })
    );
    await writeFakeTool(dir, "eslint", "10.13.0", "bin/eslint.js", "process.stdout.write('[]');\n");

    const res = runCli(["--repo", dir, "--policy", "quality-policy.json", "--checks", "eslint"]);
    assert.equal(res.status, 2);
    assert.equal(JSON.parse(res.stdout).checks[0].diagnostics[0].code, "INVALID_POLICY");

    // Also fail closed when --changed finds zero lintable files.
    spawnSync("git", ["init"], { cwd: dir });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
    spawnSync("git", ["add", "."], { cwd: dir });
    spawnSync("git", ["commit", "-m", "init"], { cwd: dir });

    const changedRes = runCli(["--repo", dir, "--policy", "quality-policy.json", "--checks", "eslint", "--changed"]);
    assert.equal(changedRes.status, 2);
    assert.equal(JSON.parse(changedRes.stdout).checks[0].diagnostics[0].code, "INVALID_POLICY");
  });
});

test("classifies located tsconfig.json diagnostics as tool-error (exit 2)", async () => {
  await withTempRepo(async (dir) => {
    await writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {} }));
    await writeFakeTool(
      dir,
      "typescript",
      "5.5.4",
      "bin/tsc",
      `process.stdout.write("tsconfig.json(1,22): error TS5023: Unknown compiler option 'bad'.\\n"); process.exit(2);`
    );

    const res = runCli(["--repo", dir, "--checks", "typecheck"]);
    assert.equal(res.status, 2);
    const report = JSON.parse(res.stdout);
    assert.equal(report.outcome, "tool-error");
    assert.equal(report.checks[0].diagnostics[0].kind, "tool-error");
    assert.equal(report.checks[0].diagnostics[0].code, "TS5023");
    assert.equal(report.checks[0].diagnostics[0].path, "tsconfig.json");
  });
});
