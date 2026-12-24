import assert from "node:assert/strict";
import test from "node:test";
import { resolveExpressionPlan } from "../src/expressions/policy.mjs";
import { matchesEslintGlobs } from "../src/syntax/globs.mjs";

test("matchesEslintGlobs returns false for unmatched and ignored paths including js/mjs/cjs", () => {
  const cases = [
    ["unmatched .js file", "other/a.js", ["src/**/*.js"], []],
    ["unmatched .mjs file against ts glob", "eslint.config.mjs", ["apps/web/src/**/*.{ts,tsx}"], []],
    ["unmatched .cjs file against ts glob", "scripts/tool.cjs", ["apps/web/src/**/*.{ts,tsx}"], []],
    ["unmatched .ts file", "other/a.ts", ["src/**/*.ts"], []],
    ["unmatched .tsx file", "apps/api/src/a.tsx", ["apps/web/src/**/*.{ts,tsx}"], []],
    ["ignored .js file", "src/gen/a.js", ["src/**/*.js"], ["src/gen/**"]],
    ["ignored .ts file", "src/gen/a.ts", ["src/**/*.ts"], ["src/gen/**"]],
    ["non-code markdown file", "README.md", ["src/**/*.ts"], []],
    ["non-code json file", "package.json", ["src/**/*.ts"], []],
  ];

  for (const [label, relPath, files, ignores] of cases) {
    assert.equal(matchesEslintGlobs(relPath, files, ignores), false, label);
  }
});

test("matchesEslintGlobs returns true for matched paths across js/mjs/ts/tsx and dotfiles", () => {
  const cases = [
    ["matched .js file", "src/a.js", ["src/**/*.js"], []],
    ["matched .mjs file", "scripts/check.mjs", ["scripts/**/*.mjs"], []],
    ["matched .ts file", "src/a.ts", ["src/**/*.ts"], []],
    ["matched .tsx file", "apps/web/src/a.tsx", ["apps/web/src/**/*.{ts,tsx}"], []],
    ["matched dotfile .ts", ".config/a.ts", ["**/*.ts"], []],
  ];

  for (const [label, relPath, files, ignores] of cases) {
    assert.equal(matchesEslintGlobs(relPath, files, ignores), true, label);
  }
});

test("resolveExpressionPlan allows different modes across directories when repo contains .mjs files", () => {
  const expressions = [
    {
      rule: "no-nested-ternary",
      mode: "full-file",
      files: ["packages/a/**/*.ts"],
      ignores: [],
    },
    {
      rule: "no-nested-ternary",
      mode: "changed-expression",
      files: ["packages/b/**/*.ts"],
      ignores: [],
    },
  ];
  const afterFiles = [
    { path: "eslint.config.mjs", mode: "100644", contentHash: "h1" },
    { path: "packages/a/src/foo.ts", mode: "100644", contentHash: "h2" },
    { path: "packages/b/src/bar.ts", mode: "100644", contentHash: "h3" },
  ];

  const fileRuleModes = resolveExpressionPlan(expressions, { required: true, afterFiles });
  assert.deepEqual([...fileRuleModes.keys()].sort(), [
    "packages/a/src/foo.ts",
    "packages/b/src/bar.ts",
  ]);
  assert.equal(fileRuleModes.get("packages/a/src/foo.ts").get("no-nested-ternary"), "full-file");
  assert.equal(fileRuleModes.get("packages/b/src/bar.ts").get("no-nested-ternary"), "changed-expression");
  assert.equal(fileRuleModes.has("eslint.config.mjs"), false);
});
