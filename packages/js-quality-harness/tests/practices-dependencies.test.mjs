import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkDependencies } from "../src/dependencies/check-dependencies.mjs";
import { validateDependenciesPolicy } from "../src/dependencies/policy.mjs";
import { checkPractices } from "../src/practices/check-practices.mjs";
import { validatePracticesPolicy } from "../src/practices/policy.mjs";
import { runChecks } from "../src/run-checks.mjs";

function makeMemoryContext(filesMap, changes = []) {
  const afterFiles = Object.keys(filesMap)
    .sort()
    .map((relPath) => ({ path: relPath, mode: "100644", contentHash: "h" }));
  return {
    afterFiles,
    changes,
    readAfter: async (relPath) => {
      if (!Object.hasOwn(filesMap, relPath)) return null;
      return Buffer.from(filesMap[relPath], "utf8");
    },
  };
}

function allPracticesOff() {
  return {
    noSilentCatch: false,
    conditionInputs: false,
    cognitiveComplexity: false,
    maxCommentLines: false,
    banTsComment: false,
    noNestedComponent: false,
    noArrayIndexKey: false,
    noRenderRefAccess: false,
    noTimerAbuse: false,
    noSkippedTests: false,
    noGenericUtilFiles: false,
  };
}

test("practices and dependencies policies validate defaults and reject invalid configurations", () => {
  const pDefaults = validatePracticesPolicy({ files: ["src/**/*.{ts,tsx}"] });
  assert.equal(pDefaults.rules.noSilentCatch, true);
  assert.equal(pDefaults.rules.conditionInputs, 4);
  assert.equal(pDefaults.rules.cognitiveComplexity, 15);
  assert.equal(pDefaults.rules.maxCommentLines, 10);
  assert.throws(
    () => validatePracticesPolicy({ files: ["src/**/*.ts"], rules: allPracticesOff() }),
    (e) => e?.code === "INVALID_POLICY"
  );
  assert.throws(
    () => validatePracticesPolicy({ files: ["../escape/**/*.ts"] }),
    (e) => e?.code === "INVALID_POLICY"
  );

  const dDefaults = validateDependenciesPolicy({ files: ["src/**/*.{ts,tsx}"] });
  assert.equal(dDefaults.noCircular, true);
  assert.throws(
    () => validateDependenciesPolicy({ files: ["src/**/*.ts"], noCircular: false }),
    (e) => e?.code === "INVALID_POLICY"
  );
});

test("practices catches silent catch, condition inputs, cognitive complexity, comment lines, and @ts-ignore", async () => {
  const ctx = makeMemoryContext({
    "src/errors.ts": [
      "export async function load(p: Promise<number[]>) {",
      "  try { return await p; } catch { return []; }",
      "}",
      "export async function ignore(p: Promise<void>) {",
      "  await p.catch(() => undefined);",
      "}",
      "export async function ok(p: Promise<number>) {",
      "  try { return await p; } catch (err) { throw new Error('failed', { cause: err }); }",
      "}",
      "",
    ].join("\n"),
    "src/conditions.ts": [
      "export function check(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean) {",
      "  if (a && b && c && d && e) return 1;",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
    "src/cognitive.ts": [
      "export function complex(a: number, b: number, c: number, d: number) {",
      "  if (a > 0) {",
      "    for (let i = 0; i < b; i += 1) {",
      "      if (c > 0 && d > 0) {",
      "        if (i % 2 === 0 || d > 5) {",
      "          if (a > 2) return i;",
      "        }",
      "      }",
      "    }",
      "  }",
      "  return 0;",
      "}",
      "",
    ].join("\n"),
    "src/comments.ts": [
      ...Array.from({ length: 11 }, (_, i) => `// line ${i}`),
      "export const x = 1;",
      "// @ts-ignore legacy",
      "// @ts-expect-error tracked in Tier B",
      "export const y: number = 2;",
      "",
    ].join("\n"),
  });

  const res = await checkPractices(ctx, {
    files: ["src/**/*.ts"],
    rules: {
      ...allPracticesOff(),
      noSilentCatch: true,
      conditionInputs: 4,
      cognitiveComplexity: 10,
      maxCommentLines: 10,
      banTsComment: true,
    },
  });

  assert.equal(res.outcome, "violation");
  const rules = new Map();
  for (const d of res.diagnostics) {
    const list = rules.get(d.path) ?? [];
    list.push(d.rule);
    rules.set(d.path, list);
  }
  assert.deepEqual(rules.get("src/errors.ts"), ["harness/no-silent-catch", "harness/no-silent-catch"]);
  assert.deepEqual(rules.get("src/conditions.ts"), ["harness/condition-inputs"]);
  assert.deepEqual(rules.get("src/cognitive.ts"), ["harness/cognitive-complexity"]);
  assert.deepEqual(rules.get("src/comments.ts"), ["harness/max-comment-lines", "harness/ban-ts-comment"]);
});

test("practices enforces React rules, lazy-init ref whitelist, timer cleanup, skipped tests, and new generic util files", async () => {
  const ctx = makeMemoryContext(
    {
      "src/bad.tsx": [
        "import { useEffect, useRef, useState } from 'react';",
        "export function Bad({ items }: { items: string[] }) {",
        "  const [count, setCount] = useState(0);",
        "  const cacheRef = useRef<number | null>(null);",
        "  const flagRef = useRef(false);",
        "  const badName = useRef(null);",
        "  if (cacheRef.current === null) { cacheRef.current = 123; }",
        "  const readInRender = cacheRef.current;",
        "  function Inner() { return <span />; }",
        "  useEffect(() => {",
        "    if (!flagRef.current) { flagRef.current = true; }",
        "    setTimeout(() => { setCount(1); }, 0);",
        "  }, []);",
        "  return <div>{readInRender}{count}{badName.current}<Inner />{items.map((x, idx) => <p key={idx}>{x}</p>)}</div>;",
        "}",
        "",
      ].join("\n"),
      "src/good-lazy-ref.tsx": [
        "import { useEffect, useRef } from 'react';",
        "export function Good({ items }: { items: { id: string }[] }) {",
        "  const mapRef = useRef<Map<string, number> | null>(null);",
        "  if (mapRef.current === null) {",
        "    mapRef.current = new Map();",
        "  }",
        "  useEffect(() => {",
        "    const id = window.setTimeout(() => {}, 100);",
        "    return () => window.clearTimeout(id);",
        "  }, []);",
        "  return <div>{items.map((item) => <p key={item.id}>{item.id}</p>)}</div>;",
        "}",
        "",
      ].join("\n"),
      "src/sample.test.ts": [
        "import { it } from 'node:test';",
        "it.skip('skipped', () => {});",
        "it.only('focused', () => {});",
        "it.todo('later');",
        "",
      ].join("\n"),
      "src/utils.ts": "export const legacy = 1;\n",
      "src/sub/helpers.ts": "export const added = 1;\n",
    },
    [{ oldPath: null, newPath: "src/sub/helpers.ts", kind: "add", hunks: [] }]
  );

  const res = await checkPractices(ctx, {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      ...allPracticesOff(),
      noNestedComponent: true,
      noArrayIndexKey: true,
      noRenderRefAccess: true,
      noTimerAbuse: true,
      noSkippedTests: true,
      noGenericUtilFiles: true,
    },
  });

  assert.equal(res.outcome, "violation");
  const byFile = (p) => res.diagnostics.filter((d) => d.path === p).map((d) => d.rule);
  assert.equal(byFile("src/good-lazy-ref.tsx").length, 0);
  assert.equal(byFile("src/utils.ts").length, 0);
  assert.deepEqual(byFile("src/sub/helpers.ts"), ["harness/no-generic-util-file"]);
  assert.deepEqual(byFile("src/sample.test.ts"), [
    "harness/no-skipped-tests",
    "harness/no-skipped-tests",
    "harness/no-skipped-tests",
  ]);
  const badRules = new Set(byFile("src/bad.tsx"));
  assert.ok(badRules.has("harness/no-nested-component"));
  assert.ok(badRules.has("harness/no-array-index-key"));
  assert.ok(badRules.has("harness/no-render-ref-access"));
  assert.ok(badRules.has("harness/no-timer-abuse"));
});

test("dependencies detects cycles, deep component imports, restricted imports/globals, and unused exports", async () => {
  const ctx = makeMemoryContext({
    "src/a.ts": "import { b } from './b.js';\nexport const a = b + 1;\nexport const dead = 42;\n",
    "src/b.ts": "import { a } from './a.js';\nexport const b = a + 1;\n",
    "src/components/Card/index.tsx": "export { CardInner } from './inner.js';\n",
    "src/components/Card/inner.tsx": "export const CardInner = () => null;\n",
    "src/pages/home.tsx": [
      "import { CardInner } from '../components/Card/inner.js';",
      "import prisma from '@prisma/client';",
      "export const run = () => { console.log(CardInner, prisma); return fetch('/api'); };",
      "",
    ].join("\n"),
    "src/infra/http.ts": "export const callApi = (url: string) => fetch(url);\n",
  });

  const res = await checkDependencies(ctx, {
    files: ["src/**/*.{ts,tsx}"],
    noCircular: true,
    componentDirectoryImports: {
      enabled: true,
      directories: ["src/components/*/index.tsx"],
      ignores: [],
    },
    restrictedImports: [
      {
        name: "no-prisma-in-pages",
        from: ["src/pages/**/*.{ts,tsx}"],
        disallow: ["@prisma/*"],
      },
    ],
    restrictedGlobals: [
      {
        globals: ["fetch", "localStorage"],
        files: ["src/**/*.{ts,tsx}"],
        ignores: ["src/infra/**"],
      },
    ],
    noUnusedExports: {
      enabled: true,
      entryFiles: ["src/pages/**", "src/infra/**"],
      ignores: [],
    },
  });

  assert.equal(res.outcome, "violation");
  const rulePairs = res.diagnostics.map((d) => [d.path, d.rule]);
  assert.ok(rulePairs.some(([p, r]) => p === "src/a.ts" && r === "harness/no-circular-dependency"));
  assert.ok(rulePairs.some(([p, r]) => p === "src/a.ts" && r === "harness/no-unused-exports"));
  assert.ok(rulePairs.some(([p, r]) => p === "src/pages/home.tsx" && r === "harness/component-directory-imports"));
  assert.ok(rulePairs.some(([p, r]) => p === "src/pages/home.tsx" && r === "harness/no-restricted-imports"));
  assert.ok(rulePairs.some(([p, r]) => p === "src/pages/home.tsx" && r === "harness/no-restricted-globals"));
  assert.equal(res.diagnostics.filter((d) => d.path === "src/infra/http.ts").length, 0);
});

test("practices and dependencies integrate with runChecks snapshot session and fail closed on SYNTAX_ERROR", async () => {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "prac-dep-repo-"));
  try {
    await mkdir(path.join(repoRoot, "src"), { recursive: true });
    await writeFile(
      path.join(repoRoot, "quality-policy.json"),
      JSON.stringify({
        version: 1,
        typecheck: null,
        expressions: [],
        parameters: null,
        practices: { files: ["src/**/*.{ts,tsx}"] },
        dependencies: { files: ["src/**/*.{ts,tsx}"] },
      }, null, 2)
    );
    await writeFile(path.join(repoRoot, "src/ok.ts"), "export const ok = 1;\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoRoot });
    execFileSync("git", ["config", "user.email", "t@e"], { cwd: repoRoot });
    execFileSync("git", ["add", "-A"], { cwd: repoRoot });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoRoot });

    const passReport = await runChecks({
      repoRoot,
      target: "worktree",
      policyPath: "quality-policy.json",
      checks: ["practices", "dependencies"],
      scopes: ["all"],
    });
    assert.equal(passReport.outcome, "pass");
    assert.deepEqual(passReport.checks.map((c) => c.id), ["practices", "dependencies"]);

    await writeFile(path.join(repoRoot, "src/broken.ts"), "export const = (;\n");
    const errReport = await runChecks({
      repoRoot,
      target: "worktree",
      policyPath: "quality-policy.json",
      checks: ["practices", "dependencies"],
      scopes: ["all"],
    });
    assert.equal(errReport.outcome, "tool-error");
    assert.ok(errReport.checks.every((c) => c.diagnostics.some((d) => d.code === "SYNTAX_ERROR")));
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
