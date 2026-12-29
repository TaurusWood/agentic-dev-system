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

test("practices supports explicit noSkippedTests scope without widening defaults or running production rules on test-only files", async () => {
  assert.equal(validatePracticesPolicy({ files: ["src/**/*.ts"] }).rules.noSkippedTests.hasExplicitFiles, false);
  assert.equal(
    validatePracticesPolicy({ files: ["src/**/*.ts"], rules: { noSkippedTests: true } }).rules.noSkippedTests.hasExplicitFiles,
    false
  );
  assert.equal(
    validatePracticesPolicy({ files: ["src/**/*.ts"], rules: { noSkippedTests: { enabled: true } } }).rules.noSkippedTests.hasExplicitFiles,
    false
  );
  assert.equal(
    validatePracticesPolicy({ files: ["src/**/*.ts"], rules: { noSkippedTests: { files: ["src/**/*.test.ts"] } } }).rules.noSkippedTests.hasExplicitFiles,
    true
  );

  const testTriggers = [
    "// line 1",
    "// line 2",
    "// line 3",
    "// line 4",
    "export function helper(a: boolean, b: boolean, c: boolean, d: boolean, e: boolean) {",
    "  try { if (a && b && c && d && e) return [1]; } catch { return []; }",
    "  return [2];",
    "}",
  ].join("\n");

  const ctx = makeMemoryContext({
    "src/skipped.test.ts": `import { it } from 'node:test';\n${testTriggers}\nit.skip('skipped', () => {});\n`,
    "src/clean.test.ts": `import { it } from 'node:test';\n${testTriggers}\nit('ok', () => {});\n`,
    "src/ignored.test.ts": "import { it } from 'node:test';\nit.skip('ignored', () => {});\n",
    "src/prod.ts": "export function load() { try { return [1]; } catch { return []; } }\n",
  });

  const explicitRes = await checkPractices(ctx, {
    files: ["src/**/*.ts"],
    ignores: ["src/**/*.test.ts"],
    rules: {
      ...allPracticesOff(),
      noSilentCatch: true,
      conditionInputs: 4,
      cognitiveComplexity: 5,
      maxCommentLines: 3,
      noSkippedTests: {
        enabled: true,
        files: ["src/**/*.test.ts"],
        ignores: ["src/ignored.test.ts"],
      },
    },
  });

  assert.equal(explicitRes.outcome, "violation");
  assert.equal(explicitRes.filesExamined, 3);
  assert.deepEqual(
    explicitRes.diagnostics.map((d) => [d.path, d.rule]),
    [
      ["src/prod.ts", "harness/no-silent-catch"],
      ["src/skipped.test.ts", "harness/no-skipped-tests"],
    ]
  );

  const overlapRes = await checkPractices(ctx, {
    files: ["src/**/*.ts"],
    ignores: ["src/clean.test.ts", "src/ignored.test.ts", "src/prod.ts"],
    rules: {
      ...allPracticesOff(),
      noSilentCatch: true,
      noSkippedTests: {
        enabled: true,
        files: ["src/**/*.test.ts"],
        ignores: ["src/clean.test.ts", "src/ignored.test.ts"],
      },
    },
  });

  assert.equal(overlapRes.filesExamined, 1);
  assert.deepEqual(
    overlapRes.diagnostics.map((d) => [d.path, d.rule]),
    [
      ["src/skipped.test.ts", "harness/no-silent-catch"],
      ["src/skipped.test.ts", "harness/no-skipped-tests"],
    ]
  );

  const { noSkippedTests: _defaultOff, ...otherPracticesOff } = allPracticesOff();

  const omittedInScopeRes = await checkPractices(ctx, {
    files: ["src/**/*.ts"],
    ignores: ["src/clean.test.ts", "src/ignored.test.ts", "src/prod.ts"],
    rules: {
      ...otherPracticesOff,
      noSilentCatch: true,
    },
  });
  assert.equal(omittedInScopeRes.filesExamined, 1);
  assert.deepEqual(
    omittedInScopeRes.diagnostics.map((d) => [d.path, d.rule]),
    [
      ["src/skipped.test.ts", "harness/no-silent-catch"],
      ["src/skipped.test.ts", "harness/no-skipped-tests"],
    ]
  );

  const disabledInScopeRes = await checkPractices(ctx, {
    files: ["src/**/*.ts"],
    ignores: ["src/clean.test.ts", "src/ignored.test.ts", "src/prod.ts"],
    rules: {
      ...otherPracticesOff,
      noSilentCatch: true,
      noSkippedTests: false,
    },
  });
  assert.equal(disabledInScopeRes.filesExamined, 1);
  assert.deepEqual(
    disabledInScopeRes.diagnostics.map((d) => [d.path, d.rule]),
    [["src/skipped.test.ts", "harness/no-silent-catch"]]
  );

  for (const noSkippedTests of [undefined, true, { enabled: true }, { enabled: false, files: ["src/**/*.test.ts"] }]) {
    const compatRules = {
      ...otherPracticesOff,
      noSilentCatch: true,
      ...(noSkippedTests === undefined ? {} : { noSkippedTests }),
    };
    if (noSkippedTests === undefined) {
      assert.equal(Object.hasOwn(compatRules, "noSkippedTests"), false);
    }
    const compatRes = await checkPractices(ctx, {
      files: ["src/**/*.ts"],
      ignores: ["src/**/*.test.ts"],
      rules: compatRules,
    });
    assert.equal(compatRes.filesExamined, 1);
    assert.deepEqual(
      compatRes.diagnostics.map((d) => [d.path, d.rule]),
      [["src/prod.ts", "harness/no-silent-catch"]]
    );
  }
});

test("dependencies restrictedImports matches wildcard prefixes with trailing /** or /* while preserving general * compatibility", async () => {
  const ctx = makeMemoryContext({
    "src/internal/secret.ts": "export const secret = 1;\n",
    "src/cli/color-audit-cli.ts": "export const runCli = 1;\n",
    "src/pages/helper.ts": "export const helper = 2;\n",
    "src/modules/recommendation-session/nested/example.ts": [
      "import '../../../cli/color-audit-cli.js';",
      "export const nested = 1;",
      "",
    ].join("\n"),
    "src/star-only/index.ts": [
      "import '@what-to-eat/contracts/src';",
      "import '@what-to-eat/contracts/src/sub';",
      "import '@what-to-eat/contracts/public/src/sub';",
      "",
    ].join("\n"),
    "src/pages/home.ts": [
      "import '@what-to-eat/contracts/src';",
      "import '@what-to-eat/contracts/src/abc';",
      "import '@what-to-eat/contracts/src/a/b';",
      "import '@what-to-eat/contracts/dist';",
      "import '@what-to-eat/contracts/dist/index.js';",
      "import '@what-to-eat/contracts/dist/a/b.js';",
      "import '@what-to-eat/database';",
      "import '@what-to-eat/database/client';",
      "import '@prisma/client';",
      "import '@prisma/client/runtime';",
      "import 'node:fs';",
      "import 'node:fs/promises';",
      "import { secret } from '../internal/secret.js';",
      "import '@what-to-eat/contracts';",
      "import '@what-to-eat/contracts/src-other';",
      "import '@what-to-eat/contracts/public/src/a';",
      "import '@other/contracts/src/a';",
      "import '@what-to-eat/contracts/dist-other';",
      "import '@what-to-eat/contracts/public/dist/a';",
      "import { helper } from './helper.js';",
      "export async function load() { await import('@what-to-eat/contracts/src/lazy'); return [secret, helper]; }",
      "",
    ].join("\n"),
  });

  const res = await checkDependencies(ctx, {
    files: ["src/**/*.ts"],
    noCircular: false,
    restrictedImports: [
      {
        name: "boundary",
        from: ["src/pages/**/*.ts"],
        disallow: [
          "@what-to-eat/*/src/**",
          "@what-to-eat/*/dist/**",
          "@what-to-eat/database",
          "@what-to-eat/database/**",
          "@prisma/*",
          "node:*",
          "src/internal/**",
        ],
      },
      {
        name: "star-child-only",
        from: ["src/star-only/index.ts"],
        disallow: ["@what-to-eat/*/src/*"],
      },
      {
        name: "online-modules-no-cli",
        from: ["src/modules/**/*.ts"],
        disallow: ["../../cli/*", "../cli/*", "*/*-cli.js", "./*-cli.js"],
      },
    ],
  });

  assert.equal(res.outcome, "violation");
  const blocked = res.diagnostics
    .filter((d) => d.rule === "harness/no-restricted-imports")
    .map((d) => [d.path, d.message.match(/^Importing '([^']+)'/)?.[1]])
    .sort(([pa, ma], [pb, mb]) => pa.localeCompare(pb) || (ma ?? "").localeCompare(mb ?? ""));

  assert.deepEqual(
    blocked,
    [
      ["src/modules/recommendation-session/nested/example.ts", "../../../cli/color-audit-cli.js"],
      ["src/pages/home.ts", "../internal/secret.js"],
      ["src/pages/home.ts", "@prisma/client"],
      ["src/pages/home.ts", "@prisma/client/runtime"],
      ["src/pages/home.ts", "@what-to-eat/contracts/dist"],
      ["src/pages/home.ts", "@what-to-eat/contracts/dist/a/b.js"],
      ["src/pages/home.ts", "@what-to-eat/contracts/dist/index.js"],
      ["src/pages/home.ts", "@what-to-eat/contracts/src"],
      ["src/pages/home.ts", "@what-to-eat/contracts/src/a/b"],
      ["src/pages/home.ts", "@what-to-eat/contracts/src/abc"],
      ["src/pages/home.ts", "@what-to-eat/contracts/src/lazy"],
      ["src/pages/home.ts", "@what-to-eat/database"],
      ["src/pages/home.ts", "@what-to-eat/database/client"],
      ["src/pages/home.ts", "node:fs"],
      ["src/pages/home.ts", "node:fs/promises"],
      ["src/star-only/index.ts", "@what-to-eat/contracts/src/sub"],
    ].sort(([pa, ma], [pb, mb]) => pa.localeCompare(pb) || (ma ?? "").localeCompare(mb ?? ""))
  );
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
