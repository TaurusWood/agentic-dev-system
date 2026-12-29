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

test("diff-plan rejects empty, comment-only, and non-file responsibility-tree plans with tool-error", async () => {
  await withRepo(
    {
      "src/mod/index.ts": "export const ok = 1;\n",
      "blank.txt": "   \n\n",
      "comments.txt": "# comment only\n# Owner: not a file\n",
      "responsibility.txt": "推荐页面\n├─ 餐单展示\n└─ 条件调整\n",
    },
    async (repoRoot) => {
      for (const planPath of ["blank.txt", "comments.txt", "responsibility.txt"]) {
        const res = await runDiffPlan({ repoRoot, target: "worktree", planPath });
        assert.equal(res.outcome, "tool-error");
        assert.equal(res.diagnostics.length, 1);
        assert.equal(res.diagnostics[0].kind, "tool-error");
        assert.equal(res.diagnostics[0].code, "INVALID_ARGUMENT");
        assert.match(res.diagnostics[0].message, /no recognizable planned source files/i);
      }

      const cliRes = await runCli(["diff-plan", "--repo", repoRoot, "--plan", "responsibility.txt"]);
      assert.equal(cliRes.status, 2);
      assert.equal(JSON.parse(cliRes.stdout).outcome, "tool-error");
    }
  );
});

test("diff-plan scopes Owner annotations strictly to their owning file entry", async () => {
  const withState = (name) => [
    "import { useState } from 'react';",
    `export function ${name}() { const [v] = useState(0); return <div>{v}</div>; }`,
    "",
  ].join("\n");
  const withoutState = (name) => `export function ${name}() { return <div />; }\n`;

  await withRepo(
    {
      "plan.txt": [
        "# Owner: top comment must not exempt files",
        "src/mod/ [Owner: directory ignored]",
        "├─ A.tsx :: A() [Owner: local state]",
        "├─ C.tsx",
        "│  └─ useC() [Owner: React Query]",
        "├─ EmptyOwner.tsx :: EmptyOwner() [Owner:   ]",
        "├─ DelimOwner.tsx :: DelimOwner() [Owner:   · UI]",
        "├─ B.tsx :: B()",
        "├─ note [Owner: prose]",
        "",
      ].join("\n"),
      "src/mod/A.tsx": withState("A"),
      "src/mod/C.tsx": [
        "import { useState } from 'react';",
        "export function useC() { return useState(0); }",
        "",
      ].join("\n"),
      "src/mod/EmptyOwner.tsx": withState("EmptyOwner"),
      "src/mod/DelimOwner.tsx": withState("DelimOwner"),
      "src/mod/B.tsx": withState("B"),
    },
    async (repoRoot) => {
      const bad = await runDiffPlan({ repoRoot, target: "worktree", planPath: "plan.txt" });
      assert.equal(bad.outcome, "violation");
      const undeclaredStatePaths = bad.checks[0].diagnostics
        .filter((d) => d.rule === "diff-plan/undeclared-state")
        .map((d) => d.path)
        .sort();
      assert.deepEqual(undeclaredStatePaths, ["src/mod/B.tsx", "src/mod/DelimOwner.tsx", "src/mod/EmptyOwner.tsx"]);

      await writeFile(path.join(repoRoot, "src/mod/B.tsx"), withoutState("B"));
      await writeFile(path.join(repoRoot, "src/mod/EmptyOwner.tsx"), withoutState("EmptyOwner"));
      await writeFile(path.join(repoRoot, "src/mod/DelimOwner.tsx"), withoutState("DelimOwner"));
      const ok = await runDiffPlan({ repoRoot, target: "worktree", planPath: "plan.txt" });
      assert.equal(ok.outcome, "pass");
    }
  );
});

test("diff-plan preserves unindented symbol declarations after a file entry", async () => {
  await withRepo(
    {
      "flat-plan.txt": [
        "src/Card.tsx",
        "Card({title})",
        "Required()",
        "",
      ].join("\n"),
      "src/Card.tsx": "export function Card({ wrong }: { wrong: string }) { return <div>{wrong}</div>; }\n",
    },
    async (repoRoot) => {
      const res = await runDiffPlan({ repoRoot, target: "worktree", planPath: "flat-plan.txt" });
      assert.equal(res.outcome, "violation");
      const rules = new Set(res.checks[0].diagnostics.map((d) => d.rule));
      assert.ok(rules.has("diff-plan/props-mismatch"));
      assert.ok(rules.has("diff-plan/missing-export"));
    }
  );
});
