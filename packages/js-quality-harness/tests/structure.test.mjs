import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runChecks } from "../src/run-checks.mjs";
import { checkStructure } from "../src/structure/check-structure.mjs";
import { DEFAULT_STRUCTURE_RULES, validateStructurePolicy } from "../src/structure/policy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const cliPath = path.join(packageRoot, "src", "cli.mjs");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Structure Test",
  GIT_AUTHOR_EMAIL: "structure-test@example.com",
  GIT_COMMITTER_NAME: "Structure Test",
  GIT_COMMITTER_EMAIL: "structure-test@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  }).trim();
}

function makeMemoryContext(filesMap) {
  const afterFiles = Object.keys(filesMap)
    .sort()
    .map((relPath) => ({ path: relPath, mode: "100644", contentHash: "test" }));
  return {
    afterFiles,
    readAfter: async (relPath) => {
      if (!Object.hasOwn(filesMap, relPath)) return null;
      return Buffer.from(filesMap[relPath], "utf8");
    },
  };
}

function runCliAsync(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: packageRoot,
      env: process.env,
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

async function withTempRepo(files, fn) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "structure-test-repo-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(repoRoot, relPath);
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, content);
    }
    git(repoRoot, "init", "-b", "main");
    git(repoRoot, "config", "user.name", "Structure Test");
    git(repoRoot, "config", "user.email", "structure-test@example.com");
    git(repoRoot, "add", "-A");
    git(repoRoot, "commit", "-m", "initial structure fixture");
    return await fn(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("structure policy validation applies defaults, supports disabling rules, and rejects invalid policies", () => {
  const defaults = validateStructurePolicy({ files: ["src/**/*.{ts,tsx}"] });
  assert.deepEqual(defaults.files, ["src/**/*.{ts,tsx}"]);
  assert.deepEqual(defaults.ignores, []);
  assert.equal(defaults.rules.oneComponentPerFile, DEFAULT_STRUCTURE_RULES.oneComponentPerFile);
  assert.equal(defaults.rules.maxFileLines, 250);
  assert.equal(defaults.rules.maxFunctionLines, 80);
  assert.equal(defaults.rules.complexity, 15);
  assert.equal(defaults.rules.maxDepth, 2);
  assert.equal(defaults.rules.maxComponentProps, 8);
  assert.equal(defaults.rules.maxUseState, 3);
  assert.deepEqual(defaults.rules.noInlineSvg, {
    enabled: true,
    files: ["**/*.tsx"],
    ignores: [],
  });

  const custom = validateStructurePolicy({
    files: ["apps/**/*.tsx"],
    ignores: ["**/*.test.tsx"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: 300,
      maxFunctionLines: null,
      complexity: 12,
      maxDepth: false,
      maxComponentProps: 5,
      maxUseState: 0,
      noInlineSvg: {
        enabled: true,
        files: ["apps/**/*.tsx"],
        ignores: ["apps/h5/src/components/icons/**"],
      },
    },
  });
  assert.equal(custom.rules.oneComponentPerFile, false);
  assert.equal(custom.rules.maxFileLines, 300);
  assert.equal(custom.rules.maxFunctionLines, null);
  assert.equal(custom.rules.complexity, 12);
  assert.equal(custom.rules.maxDepth, null);
  assert.equal(custom.rules.maxComponentProps, 5);
  assert.equal(custom.rules.maxUseState, 0);
  assert.deepEqual(custom.rules.noInlineSvg.ignores, ["apps/h5/src/components/icons/**"]);

  assert.equal(validateStructurePolicy(null, { required: false }), null);
  assert.equal(validateStructurePolicy(undefined, { required: false }), null);

  const invalidCases = [
    ["null when required", null],
    ["missing files", {}],
    ["empty files", { files: [] }],
    ["escaping files", { files: ["../src/**/*.ts"] }],
    ["absolute ignores", { files: ["src/**/*.ts"], ignores: ["/abs/**"] }],
    ["unknown top key", { files: ["src/**/*.ts"], mode: "full-file" }],
    ["unknown rule key", { files: ["src/**/*.ts"], rules: { maxLines: 100 } }],
    ["zero maxFileLines", { files: ["src/**/*.ts"], rules: { maxFileLines: 0 } }],
    ["negative maxUseState", { files: ["src/**/*.ts"], rules: { maxUseState: -1 } }],
    ["float complexity", { files: ["src/**/*.ts"], rules: { complexity: 5.5 } }],
    ["non-boolean oneComponentPerFile", { files: ["src/**/*.ts"], rules: { oneComponentPerFile: "yes" } }],
    ["unknown noInlineSvg field", { files: ["src/**/*.tsx"], rules: { noInlineSvg: { allow: [] } } }],
    ["escaping noInlineSvg ignore", { files: ["src/**/*.tsx"], rules: { noInlineSvg: { ignores: ["../icons/**"] } } }],
    [
      "all rules disabled",
      {
        files: ["src/**/*.ts"],
        rules: {
          oneComponentPerFile: false,
          maxFileLines: false,
          maxFunctionLines: null,
          complexity: false,
          maxDepth: null,
          maxComponentProps: false,
          maxUseState: null,
          noInlineSvg: false,
        },
      },
    ],
  ];

  for (const [label, policy] of invalidCases) {
    assert.throws(
      () => validateStructurePolicy(policy, { required: true }),
      (error) => error?.code === "INVALID_POLICY",
      `expected INVALID_POLICY for ${label}`
    );
  }
});

test("harness/one-component-per-file allows single component/helpers/constants and flags extra components", async () => {
  const ctx = makeMemoryContext({
    "src/single.tsx": [
      "export const MAX_COUNT = 10;",
      "function formatLabel(name: string) { return name.trim(); }",
      "export function SingleCard({ name }: { name: string }) {",
      "  return <div>{formatLabel(name)}</div>;",
      "}",
      "",
    ].join("\n"),
    "src/multi.tsx": [
      "function TinyIcon() {",
      "  return <span />;",
      "}",
      "export const MainCard = () => <div><TinyIcon /></div>;",
      "export const API = () => <div />;",
      "",
    ].join("\n"),
  });

  const res = await checkStructure(ctx, {
    files: ["src/**/*.tsx"],
    rules: {
      oneComponentPerFile: true,
      maxFileLines: false,
      maxFunctionLines: false,
      complexity: false,
      maxDepth: false,
      maxComponentProps: false,
      maxUseState: false,
      noInlineSvg: false,
    },
  });

  assert.equal(res.outcome, "violation");
  assert.equal(res.filesExamined, 2);
  assert.equal(res.diagnostics.length, 1);
  assert.equal(res.diagnostics[0].rule, "harness/one-component-per-file");
  assert.equal(res.diagnostics[0].path, "src/multi.tsx");
  assert.match(res.diagnostics[0].message, /MainCard/);
});

test("max-lines and max-lines-per-function count effective lines excluding blanks and comments", async () => {
  const longLines = Array.from({ length: 251 }, (_, i) => `export const v${i} = ${i};`).join("\n");
  const paddedOk = [
    ...Array.from({ length: 249 }, (_, i) => `export const ok${i} = ${i};`),
    "",
    "// trailing comment",
    "/* block",
    " * comment",
    " */",
  ].join("\n");
  const longFn = [
    "export function bigFn(x: number) {",
    "  let sum = x;",
    ...Array.from({ length: 79 }, (_, i) => `  sum += ${i};`),
    "  return sum;",
    "}",
  ].join("\n");

  const ctx = makeMemoryContext({
    "src/too-long.ts": longLines + "\n",
    "src/padded-ok.ts": paddedOk + "\n",
    "src/long-fn.ts": longFn + "\n",
  });

  const res = await checkStructure(ctx, {
    files: ["src/**/*.ts"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: 250,
      maxFunctionLines: 80,
      complexity: false,
      maxDepth: false,
      maxComponentProps: false,
      maxUseState: false,
      noInlineSvg: false,
    },
  });

  assert.equal(res.outcome, "violation");
  assert.equal(res.diagnostics.filter((d) => d.path === "src/padded-ok.ts").length, 0);
  assert.ok(res.diagnostics.some((d) => d.path === "src/too-long.ts" && d.rule === "max-lines"));
  assert.ok(res.diagnostics.some((d) => d.path === "src/long-fn.ts" && d.rule === "max-lines-per-function"));
});

test("complexity and max-depth enforce default and custom thresholds", async () => {
  const complexCode = [
    "export function decide(a: number) {",
    "  if (a === 1) return 1;",
    "  if (a === 2) return 2;",
    "  if (a === 3) return 3;",
    "  if (a === 4) return 4;",
    "  if (a === 5) return 5;",
    "  return 0;",
    "}",
    "export function nested(a: boolean, b: boolean, c: boolean) {",
    "  if (a) {",
    "    if (b) {",
    "      if (c) return 1;",
    "    }",
    "  }",
    "  return 0;",
    "}",
    "",
  ].join("\n");

  const ctx = makeMemoryContext({ "src/logic.ts": complexCode });
  const strictRes = await checkStructure(ctx, {
    files: ["src/**/*.ts"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: false,
      maxFunctionLines: false,
      complexity: 5,
      maxDepth: 2,
      maxComponentProps: false,
      maxUseState: false,
      noInlineSvg: false,
    },
  });
  assert.equal(strictRes.outcome, "violation");
  assert.ok(strictRes.diagnostics.some((d) => d.rule === "complexity"));
  assert.ok(strictRes.diagnostics.some((d) => d.rule === "max-depth"));

  const relaxedRes = await checkStructure(ctx, {
    files: ["src/**/*.ts"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: false,
      maxFunctionLines: false,
      complexity: 15,
      maxDepth: 3,
      maxComponentProps: false,
      maxUseState: false,
      noInlineSvg: false,
    },
  });
  assert.equal(relaxedRes.outcome, "pass");
});

test("harness/max-component-props handles destructured props, local interfaces/aliases, and PropsWithChildren intersections", async () => {
  const ctx = makeMemoryContext({
    "src/iface-too-many.tsx": [
      "import type { PropsWithChildren } from 'react';",
      "interface BaseProps { a: number; b: number; c: number; d: number; }",
      "type ExtendedProps = PropsWithChildren<BaseProps & { e: number; f: number; g: number; h: number; }>;",
      "export function Heavy(props: ExtendedProps) { return <div>{props.a}</div>; }",
      "",
    ].join("\n"),
    "src/destructured-too-many.tsx": [
      "export function Destructured({ a, b, c, d, e }: { a: number; b: number; c: number; d: number; e: number }) {",
      "  return <div>{a}{b}{c}{d}{e}</div>;",
      "}",
      "",
    ].join("\n"),
    "src/ok.tsx": [
      "interface SmallProps { a: number; b: number; }",
      "export function Light({ a, b }: SmallProps) { return <div>{a}{b}</div>; }",
      "",
    ].join("\n"),
  });

  const defaultLimit = await checkStructure(ctx, {
    files: ["src/**/*.tsx"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: false,
      maxFunctionLines: false,
      complexity: false,
      maxDepth: false,
      maxComponentProps: 8,
      maxUseState: false,
      noInlineSvg: false,
    },
  });
  assert.equal(defaultLimit.outcome, "violation");
  assert.deepEqual(
    defaultLimit.diagnostics.map((d) => [d.path, d.rule]),
    [["src/iface-too-many.tsx", "harness/max-component-props"]]
  );
  assert.match(defaultLimit.diagnostics[0].message, /9 props/);

  const customLimit = await checkStructure(ctx, {
    files: ["src/**/*.tsx"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: false,
      maxFunctionLines: false,
      complexity: false,
      maxDepth: false,
      maxComponentProps: 4,
      maxUseState: false,
      noInlineSvg: false,
    },
  });
  assert.deepEqual(
    customLimit.diagnostics.map((d) => d.path).sort(),
    ["src/destructured-too-many.tsx", "src/iface-too-many.tsx"]
  );
});

test("harness/max-use-state counts useState and React.useState per top-level component and custom hook", async () => {
  const ctx = makeMemoryContext({
    "src/stateful.tsx": [
      "import React, { useState } from 'react';",
      "export function Stateful() {",
      "  const [a] = useState(0);",
      "  const [b] = React.useState(0);",
      "  const [c] = useState(0);",
      "  const [d] = useState(0);",
      "  return <div>{a}{b}{c}{d}</div>;",
      "}",
      "",
    ].join("\n"),
    "src/use-form.ts": [
      "import { useState } from 'react';",
      "export function useForm() {",
      "  const [a] = useState(1);",
      "  const [b] = useState(2);",
      "  const [c] = useState(3);",
      "  const [d] = useState(4);",
      "  return { a, b, c, d };",
      "}",
      "",
    ].join("\n"),
    "src/clean.tsx": [
      "import { useState } from 'react';",
      "export function Clean() {",
      "  const [a] = useState(1);",
      "  const [b] = useState(2);",
      "  const [c] = useState(3);",
      "  return <div>{a}{b}{c}</div>;",
      "}",
      "",
    ].join("\n"),
  });

  const res = await checkStructure(ctx, {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: false,
      maxFunctionLines: false,
      complexity: false,
      maxDepth: false,
      maxComponentProps: false,
      maxUseState: 3,
      noInlineSvg: false,
    },
  });
  assert.equal(res.outcome, "violation");
  assert.deepEqual(
    res.diagnostics.map((d) => [d.path, d.rule]),
    [
      ["src/stateful.tsx", "harness/max-use-state"],
      ["src/use-form.ts", "harness/max-use-state"],
    ]
  );
});

test("harness/no-inline-svg blocks inline <svg> in business TSX, honors ignores, and skips custom components and non-TSX", async () => {
  const ctx = makeMemoryContext({
    "src/pages/Home.tsx": "export function Home() { return <svg><path d='' /></svg>; }\n",
    "src/components/SvgWrapper.tsx": "export function SvgWrapper() { return <SvgIcon />; }\n",
    "src/components/icons/Logo.tsx": "export function Logo() { return <svg><circle r='1' /></svg>; }\n",
    "src/domain/svg-helper.ts": "export const tag = '<svg></svg>';\n",
  });

  const res = await checkStructure(ctx, {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      oneComponentPerFile: false,
      maxFileLines: false,
      maxFunctionLines: false,
      complexity: false,
      maxDepth: false,
      maxComponentProps: false,
      maxUseState: false,
      noInlineSvg: {
        enabled: true,
        files: ["src/**/*.tsx"],
        ignores: ["src/components/icons/**"],
      },
    },
  });

  assert.equal(res.outcome, "violation");
  assert.deepEqual(
    res.diagnostics.map((d) => [d.path, d.rule]),
    [["src/pages/Home.tsx", "harness/no-inline-svg"]]
  );
});

test("structure check ignores inline eslint-disable, fails closed on SYNTAX_ERROR, preserves snapshot isolation, and keeps legacy policies compatible", async () => {
  await withTempRepo(
    {
      "quality-policy.json": JSON.stringify(
        {
          version: 1,
          typecheck: null,
          expressions: [
            {
              rule: "no-nested-ternary",
              mode: "full-file",
              files: ["src/**/*.{ts,tsx}"],
              ignores: [],
            },
          ],
          parameters: {
            files: ["src/**/*.{ts,tsx}"],
            ignores: [],
            limit: 4,
          },
          structure: {
            files: ["src/**/*.{ts,tsx}"],
            ignores: [],
          },
        },
        null,
        2
      ),
      "src/page.tsx": [
        "/* eslint-disable harness/no-inline-svg */",
        "export function Page() {",
        "  // eslint-disable-next-line harness/no-inline-svg",
        "  return <svg />;",
        "}",
        "",
      ].join("\n"),
    },
    async (repoRoot) => {
      // Partial staging: staged file is clean, worktree has inline <svg>
      await writeFile(path.join(repoRoot, "src/clean-staged.tsx"), "export function Clean() { return <div />; }\n");
      git(repoRoot, "add", "src/clean-staged.tsx");
      await writeFile(
        path.join(repoRoot, "src/clean-staged.tsx"),
        "export function Clean() { return <svg />; }\n"
      );

      const indexReport = await runChecks({
        repoRoot,
        target: "index",
        policyPath: "quality-policy.json",
        checks: ["expressions", "parameters", "structure"],
        scopes: ["all"],
      });
      assert.equal(indexReport.outcome, "violation");
      assert.deepEqual(indexReport.checks.map((c) => c.id), ["expressions", "parameters", "structure"]);
      const structCheck = indexReport.checks[2];
      assert.deepEqual(
        structCheck.diagnostics.map((d) => [d.path, d.rule]),
        [["src/page.tsx", "harness/no-inline-svg"]]
      );

      const worktreeCli = await runCliAsync([
        "--repo",
        repoRoot,
        "--target",
        "worktree",
        "--policy",
        "quality-policy.json",
        "--checks",
        "structure",
        "--format",
        "json",
      ]);
      assert.equal(worktreeCli.status, 1);
      const wtReport = JSON.parse(worktreeCli.stdout);
      assert.deepEqual(
        wtReport.checks[0].diagnostics.map((d) => d.path),
        ["src/clean-staged.tsx", "src/page.tsx"]
      );

      // Syntax error returns exit 2 / SYNTAX_ERROR
      await writeFile(path.join(repoRoot, "src/broken.ts"), "export const x = (;\n");
      const synCli = await runCliAsync([
        "--repo",
        repoRoot,
        "--target",
        "worktree",
        "--policy",
        "quality-policy.json",
        "--checks",
        "structure",
        "--format",
        "json",
      ]);
      assert.equal(synCli.status, 2);
      const synReport = JSON.parse(synCli.stdout);
      assert.ok(synReport.checks[0].diagnostics.some((d) => d.code === "SYNTAX_ERROR" && d.path === "src/broken.ts"));

      // Legacy policy without `structure` key stays valid when structure is not selected
      await rm(path.join(repoRoot, "src/broken.ts"));
      await writeFile(
        path.join(repoRoot, "legacy-policy.json"),
        JSON.stringify(
          {
            version: 1,
            typecheck: null,
            expressions: [
              {
                rule: "no-nested-ternary",
                mode: "full-file",
                files: ["src/**/*.{ts,tsx}"],
                ignores: [],
              },
            ],
            parameters: null,
          },
          null,
          2
        )
      );
      const legacyReport = await runChecks({
        repoRoot,
        target: "worktree",
        policyPath: "legacy-policy.json",
        checks: ["expressions"],
        scopes: ["all"],
      });
      assert.equal(legacyReport.outcome, "pass");
    }
  );
});
