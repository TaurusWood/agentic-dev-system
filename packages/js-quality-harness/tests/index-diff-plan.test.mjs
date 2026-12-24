import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runDiffPlan } from "../src/diff-plan/diff-plan.mjs";
import { buildModuleIndex } from "../src/index/build-index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, "../src/cli.mjs");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Index Test",
  GIT_AUTHOR_EMAIL: "index@example.com",
  GIT_COMMITTER_NAME: "Index Test",
  GIT_COMMITTER_EMAIL: "index@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

async function withRepo(files, fn) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "idx-diff-repo-"));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(repoRoot, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, body);
    }
    git(repoRoot, "init", "-b", "main");
    git(repoRoot, "config", "user.name", "Index Test");
    git(repoRoot, "config", "user.email", "index@example.com");
    git(repoRoot, "add", "-A");
    git(repoRoot, "commit", "-m", "initial");
    return await fn(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("index builds signatures, JSX tree, rule.test anchors, blind-spot markers, and enforces --check", async () => {
  await withRepo(
    {
      "src/quote.ts": "export function quote(amount: number): number { return amount * 2; }\n",
      "src/orphan.ts": "export async function loadDynamic(name: string) { return import(name); }\n",
      "src/Child.tsx": "export function Child({ label }: { label: string }) { return <span>{label}</span>; }\n",
      "src/Page.tsx": "import { Child } from './Child.js';\nexport function Page() { return <Child label='hi' />; }\n",
      "src/quote.rule.test.ts": [
        "import { quote } from './quote.js';",
        "describe('quote rules', () => {",
        "  it('doubles amount', () => { quote(10); });",
        "});",
        "",
      ].join("\n"),
    },
    async (repoRoot) => {
      const built = await buildModuleIndex({
        repoRoot,
        target: "worktree",
        domain: "billing",
        scope: "src",
        write: true,
      });
      assert.equal(built.outcome, "pass");
      assert.match(built.markdown, /quote\(amount: number\): number/);
      assert.match(built.markdown, /Child -> src\/Child\.tsx/);
      assert.match(built.markdown, /doubles amount/);
      assert.match(built.markdown, /未关联 rule\.test，行为以源码与合同为准/);
      assert.match(built.markdown, /存在动态引用，结构树非全量覆盖/);

      const checkPass = await runCli([
        "index", "--repo", repoRoot, "--domain", "billing", "--scope", "src", "--check",
      ]);
      assert.equal(checkPass.status, 0);

      await writeFile(
        path.join(repoRoot, "src/quote.ts"),
        "export function quote(amount: number, tax: number): number { return amount * tax; }\n"
      );
      const checkDrift = await runCli([
        "index", "--repo", repoRoot, "--domain", "billing", "--scope", "src", "--check",
      ]);
      assert.equal(checkDrift.status, 1);
      const driftReport = JSON.parse(checkDrift.stdout);
      assert.ok(driftReport.checks[0].diagnostics.some((d) => d.rule === "harness/index-drift"));

      const diskIndex = await readFile(path.join(repoRoot, ".harness/cache/billing.index.md"), "utf8");
      assert.ok(diskIndex.includes("quote rules"));
    }
  );
});

test("diff-plan allows private helpers and flags missing/undeclared exports, props mismatch, and undeclared state", async () => {
  await withRepo(
    {
      "plan.txt": [
        "src/mod/",
        "├─ math.ts",
        "│  └─ compute(a, b): number",
        "└─ Card.tsx :: Card({ title, onClick })",
        "",
      ].join("\n"),
      "src/mod/math.ts": [
        "function privateHelper(n: number) { return n + 1; }",
        "export function compute(a: number, b: number) { return privateHelper(a) + b; }",
        "",
      ].join("\n"),
      "src/mod/Card.tsx": "export function Card({ title, onClick }: { title: string; onClick: () => void }) { return <button onClick={onClick}>{title}</button>; }\n",
    },
    async (repoRoot) => {
      const ok = await runDiffPlan({ repoRoot, target: "worktree", planPath: "plan.txt" });
      assert.equal(ok.outcome, "pass");

      await writeFile(
        path.join(repoRoot, "src/mod/Card.tsx"),
        [
          "import { useState } from 'react';",
          "export function Card({ title, extra }: { title: string; extra: boolean }) {",
          "  const [x] = useState(extra);",
          "  return <div>{title}{String(x)}</div>;",
          "}",
          "export const leaked = 1;",
          "",
        ].join("\n")
      );
      const bad = await runCli(["diff-plan", "--repo", repoRoot, "--plan", "plan.txt"]);
      assert.equal(bad.status, 1);
      const report = JSON.parse(bad.stdout);
      const rules = new Set(report.checks[0].diagnostics.map((d) => d.rule));
      assert.ok(rules.has("diff-plan/props-mismatch"));
      assert.ok(rules.has("diff-plan/undeclared-export"));
      assert.ok(rules.has("diff-plan/undeclared-state"));

      const unknownSub = await runCli(["nonexistent", "--repo", repoRoot]);
      assert.equal(unknownSub.status, 2);
      assert.equal(JSON.parse(unknownSub.stdout).outcome, "tool-error");
    }
  );
});
