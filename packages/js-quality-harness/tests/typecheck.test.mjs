import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkTypes } from "../src/typecheck/check-types.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, "..");
const template = path.join(here, "fixtures", "typecheck");
const testTypescript = path.join(packageRoot, "node_modules/typescript");

async function capture(root) {
  const bytes = new Map(); const files = [];
  async function walk(relative = "") {
    for (const name of await readdir(path.join(root, relative))) {
      const child = path.join(relative, name); if (["node_modules", ".cache", "dist"].includes(child)) continue;
      const absolute = path.join(root, child);
      if ((await stat(absolute)).isDirectory()) await walk(child);
      else { const data = await readFile(absolute); const key = child.split(path.sep).join("/"); bytes.set(key, data); files.push({ path: key, mode: "100644", contentHash: createHash("sha256").update(data).digest("hex") }); }
    }
  }
  await walk(); files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { root, beforeFiles: files, afterFiles: files, changes: [], baseRevision: "test-base", targetIdentity: "test-target", policyHash: "test-policy", readBefore: async (file) => bytes.get(file) ?? null, readAfter: async (file) => bytes.get(file) ?? null };
}
const policy = (extra = {}) => ({ baseline: null, timeoutMs: 30_000, scopes: { app: ["-p", "tsconfig.json"] }, ...extra });
async function fixture(files = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "t1-typecheck-")); await cp(template, root, { recursive: true });
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(root, name), body);
  const ctx = await capture(root);
  await cp(testTypescript, path.join(root, "node_modules/typescript"), { recursive: true, dereference: true });
  return { root, ctx };
}
async function use(files, fn) { const value = await fixture(files); try { return await fn(value); } finally { await rm(value.root, { recursive: true, force: true }); } }
async function check(ctx, typePolicy = policy(), scopes = ["app"]) { return checkTypes(ctx, typePolicy, scopes); }
async function fakeTsc(root, body) { const bin = path.join(root, "node_modules/typescript/bin/tsc"); await writeFile(bin, `#!/usr/bin/env node\n${body}\n`); await chmod(bin, 0o755); }
function assertResult(result) {
  assert.deepEqual(Object.keys(result).sort(), ["baselineHits", "diagnostics", "executions", "filesExamined", "id", "outcome", "scopes"]); assert.equal(result.id, "typecheck");
  for (const diagnostic of result.diagnostics) { assert.deepEqual(Object.keys(diagnostic).sort(), ["code", "kind", "message", "metric", "path", "range", "rule", "scope"]); assert.ok(["violation", "tool-error"].includes(diagnostic.kind)); }
  for (const execution of result.executions) assert.deepEqual(Object.keys(execution).sort(), ["argv", "error", "scope", "signal", "status", "stderr", "stdout", "timedOut"]);
}

  test("T1-01 distinguishes clean, baseline-only, and newly introduced source diagnostics", async () => {
    await use({ "tsconfig.clean.json": '{ "extends": "./tsconfig.json", "include": ["src/clean.ts"] }' }, async ({ ctx }) => { const r = await check(ctx, policy({ scopes: { clean: ["-p", "tsconfig.clean.json"] } }), ["clean"]); assertResult(r); assert.equal(r.outcome, "pass"); });
    await use({ "baseline.txt": "src/type-error.ts(line 1): TS2322\n" }, async ({ ctx }) => { const r = await check(ctx, policy({ baseline: "baseline.txt" })); assert.equal(r.outcome, "pass"); assert.deepEqual(r.baselineHits, ["src/type-error.ts(line 1): TS2322"]); });
    await use({}, async ({ ctx }) => { const r = await check(ctx); assert.equal(r.outcome, "violation"); assert.ok(r.diagnostics.some((x) => x.code === "TS2322")); });
  });
  test("T1-02 configuration diagnostics block positioned syntax/options, custom configs, cycles, refs and output escape", async () => {
    const cases = { "tsconfig.custom.json": '{ "compilerOptions": { "declaration": "bad" } }', "tsconfig.syntax.json": '{ "compilerOptions": { "strict": true,, } }', "tsconfig.a.json": '{ "extends": "./tsconfig.b.json" }', "tsconfig.b.json": '{ "extends": "./tsconfig.a.json" }', "tsconfig.ref.json": '{ "references": [{ "path": "./missing" }] }', "tsconfig.escape.json": '{ "compilerOptions": { "outDir": "../outside" }, "include": ["src/clean.ts"] }' };
    for (const name of Object.keys(cases)) await use(cases, async ({ ctx }) => { const r = await check(ctx, policy({ scopes: { custom: ["-p", name] } }), ["custom"]); assert.equal(r.outcome, "tool-error", name); assert.ok(r.diagnostics.some((x) => x.code === "CONFIG_ERROR"), name); });
  });
  test("T1-03 actual TS config API and disposable launcher classify process failures fail-closed", async () => {
    await use({ "tsconfig.json": '{ "extends": "./missing-base.json" }' }, async ({ root, ctx }) => { const ts = await import(pathToFileURL(path.join(root, "node_modules/typescript/lib/typescript.js")).href); const parsed = ts.parseJsonConfigFileContent(JSON.parse(await readFile(path.join(root, "tsconfig.json"), "utf8")), ts.sys, root, undefined, path.join(root, "tsconfig.json")); assert.ok(parsed.errors.length > 0); assert.ok(parsed.errors.every((error) => !/TS\d+/.test(ts.flattenDiagnosticMessageText(error.messageText, "\n")))); const r = await check(ctx); assert.equal(r.outcome, "tool-error"); assert.ok(r.diagnostics.some((x) => x.code === "CONFIG_ERROR")); });
    for (const [label, body, timeoutMs] of [["status", "process.exit(3)", 30_000], ["stderr", "process.stderr.write('warn\\n')", 30_000], ["stdout", "process.stdout.write('invalid output\\n')", 30_000], ["mixed output", "process.stdout.write('src/clean.ts(1,1): error TS2322: bad\\nunclassified tail\\n')", 30_000], ["status zero diagnostic", "process.stdout.write('src/clean.ts(1,1): error TS2322: bad\\n')", 30_000], ["empty nonzero", "process.exit(1)", 30_000], ["signal", "process.kill(process.pid, 'SIGTERM')", 30_000], ["timeout", "setTimeout(() => {}, 500)", 10], ["overflow", "process.stdout.write('x'.repeat(20_000_000))", 30_000]]) await use({}, async ({ root, ctx }) => { await fakeTsc(root, body); const r = await check(ctx, policy({ timeoutMs })); assert.equal(r.outcome, "tool-error", label); assert.ok(r.diagnostics.some((x) => ["PROCESS_ERROR", "OUTPUT_ERROR"].includes(x.code)), label); });
    await use({}, async ({ root, ctx }) => { await rm(path.join(root, "node_modules/typescript/bin/tsc")); const r = await check(ctx); assert.equal(r.outcome, "tool-error"); assert.ok(r.diagnostics.some((x) => x.code === "PROCESS_ERROR")); });
    await use({}, async ({ root, ctx }) => { await fakeTsc(root, "process.stdout.write('error TS18003: No inputs were found.\\n'); process.exit(2)"); const r = await check(ctx); assert.equal(r.outcome, "tool-error"); assert.ok(r.diagnostics.some((x) => ["PROCESS_ERROR", "OUTPUT_ERROR"].includes(x.code))); });
    await use({ "baseline.txt": "src/type-error.ts(line 1): TS2322\n" }, async ({ root, ctx }) => { await fakeTsc(root, "process.stdout.write('src/type-error.ts(1,1): error TS2322: bad\\n  Type is not assignable.\\n'); process.exit(1)"); const r = await check(ctx, policy({ baseline: "baseline.txt" })); assert.equal(r.outcome, "pass"); assert.deepEqual(r.baselineHits, ["src/type-error.ts(line 1): TS2322"]); });
  });
  test("T1-04 baseline grammar parses comments/duplicates and rejects malformed, missing and escaping entries", async () => {
    await use({ "baseline.txt": "# note\n\n./src/type-error.ts(line 1): TS2322\n./src/type-error.ts(line 1): TS2322\n" }, async ({ ctx }) => assert.equal((await check(ctx, policy({ baseline: "baseline.txt" }))).outcome, "pass"));
    await use({ "src/unknown.ts": "const value: unknown = {};\nvalue.member;\nexport {};\n", "tsconfig.unknown.json": '{ "extends": "./tsconfig.json", "include": ["src/unknown.ts"] }', "baseline.txt": "src/unknown.ts(line 2): TS18046\n" }, async ({ ctx }) => { const r = await check(ctx, policy({ baseline: "baseline.txt", scopes: { unknown: ["-p", "tsconfig.unknown.json"] } }), ["unknown"]); assert.equal(r.outcome, "pass"); assert.deepEqual(r.baselineHits, ["src/unknown.ts(line 2): TS18046"]); });
    for (const baseline of ["../src/type-error.ts(line 1): TS18046", "/tmp/x.ts(line 1): TS2322", "src/x.ts(line nope): TS2322"]) await use({ "baseline.txt": baseline }, async ({ ctx }) => { const r = await check(ctx, policy({ baseline: "baseline.txt" })); assert.equal(r.outcome, "tool-error"); assert.ok(r.diagnostics.some((x) => x.code === "BASELINE_ERROR")); });
    await use({}, async ({ ctx }) => { const r = await check(ctx, policy({ baseline: "missing.txt" })); assert.equal(r.outcome, "tool-error"); assert.ok(r.diagnostics.some((x) => x.code === "BASELINE_ERROR")); });
  });
  test("T1-05 stores one-pass/one-violation scope results and deduplicates baseline hits", async () => {
    await use({ "tsconfig.clean.json": '{ "extends": "./tsconfig.json", "include": ["src/clean.ts"] }' }, async ({ ctx }) => { const r = await check(ctx, policy({ scopes: { clean: ["-p", "tsconfig.clean.json"], app: ["-p", "tsconfig.json"] } }), ["clean", "app"]); assert.equal(r.outcome, "violation"); assert.deepEqual(r.scopes.map((x) => x.outcome), ["pass", "violation"]); });
    await use({ "baseline.txt": "src/type-error.ts(line 1): TS2322\n", "tsconfig.clean.json": '{ "extends": "./tsconfig.json", "include": ["src/clean.ts"] }' }, async ({ ctx }) => { const r = await check(ctx, policy({ baseline: "baseline.txt", scopes: { clean: ["-p", "tsconfig.clean.json"], app: ["-p", "tsconfig.json"], again: ["-p", "tsconfig.json"] } }), ["clean", "app", "again"]); assert.equal(r.outcome, "pass"); assert.deepEqual(r.scopes.map((x) => x.outcome), ["pass", "pass", "pass"]); assert.equal(r.executions.length, 3); assert.deepEqual(r.baselineHits, ["src/type-error.ts(line 1): TS2322"]); });
  });
  test("T1-06 rejects --update-baseline without changing bytes", async () => { await use({ "baseline.txt": "src/type-error.ts(line 1): TS2322\n" }, async ({ root, ctx }) => { const before = await readFile(path.join(root, "baseline.txt")); const r = await check(ctx, policy({ baseline: "baseline.txt" }), ["--update-baseline"]); assert.equal(r.outcome, "tool-error"); assert.ok(r.diagnostics.some((x) => x.code === "INVALID_ARGUMENT")); assert.deepEqual(await readFile(path.join(root, "baseline.txt")), before); }); });
  test("T1-07 confines composite tsbuildinfo to disposable root", async () => { await use({ "tsconfig.json": '{ "compilerOptions": { "composite": true, "tsBuildInfoFile": ".cache/build.tsbuildinfo", "outDir": "dist" }, "include": ["src/clean.ts"] }' }, async ({ root, ctx }) => { assert.equal((await check(ctx)).outcome, "pass"); assert.ok((await stat(path.join(root, ".cache/build.tsbuildinfo"))).isFile()); }); });
  test("T1-08 uses copied consumer compiler from a space-containing project", async () => { const root = await mkdtemp(path.join(tmpdir(), "t1 typecheck space ")); try { await cp(template, root, { recursive: true }); const ctx = await capture(root); await cp(testTypescript, path.join(root, "node_modules/typescript"), { recursive: true, dereference: true }); await fakeTsc(root, "process.stdout.write(require.resolve('typescript/lib/typescript.js'))"); const r = await check(ctx); assert.equal(r.outcome, "tool-error"); assert.ok(r.executions[0].stdout.includes(path.join(root, "node_modules/typescript"))); assert.ok(!r.executions[0].stdout.includes(packageRoot)); } finally { await rm(root, { recursive: true, force: true }); } });
