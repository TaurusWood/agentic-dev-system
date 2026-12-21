import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { HarnessError, resultOutcome, toolError, typeDiagnostic } from "../result.mjs";
import { inspectProject, parseScopeArgv } from "./inspect-project.mjs";
import { readBaseline } from "./read-baseline.mjs";
import { runTsc } from "./run-tsc.mjs";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function emptyResult(diagnostics = []) {
  return { id: "typecheck", outcome: resultOutcome(diagnostics), diagnostics, baselineHits: [], scopes: [], executions: [], filesExamined: null };
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateRelativePath(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a non-empty relative path`);
  }
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a relative path`);
  }
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalised || normalised === "." || path.posix.isAbsolute(normalised) || normalised.split("/").includes("..")) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a relative path without ..`);
  }
}

async function validateContext(ctx) {
  if (!isPlainObject(ctx)) {
    throw new HarnessError("INVALID_ARGUMENT", "check context must be an object");
  }
  if (typeof ctx.root !== "string" || !ctx.root.trim() || !path.isAbsolute(ctx.root)) {
    throw new HarnessError("INVALID_ARGUMENT", "check context root must be an absolute path");
  }
  if (ctx.readAfter !== undefined && typeof ctx.readAfter !== "function") {
    throw new HarnessError("INVALID_ARGUMENT", "check context readAfter must be a function");
  }
  let stats;
  try {
    stats = await stat(ctx.root);
  } catch {
    throw new HarnessError("INVALID_ARGUMENT", "check context root does not exist");
  }
  if (!stats.isDirectory()) {
    throw new HarnessError("INVALID_ARGUMENT", "check context root must be a directory");
  }
  return realpath(ctx.root);
}

function validPolicy(policy) {
  if (!isPlainObject(policy)) {
    throw new HarnessError("INVALID_POLICY", "invalid typecheck policy");
  }
  if (Object.keys(policy).some((key) => !["baseline", "timeoutMs", "scopes"].includes(key))) {
    throw new HarnessError("INVALID_POLICY", "invalid typecheck policy field");
  }
  if (!Object.hasOwn(policy, "baseline") || !Object.hasOwn(policy, "timeoutMs") || !Object.hasOwn(policy, "scopes")) {
    throw new HarnessError("INVALID_POLICY", "invalid typecheck policy: missing required field");
  }
  if (!Number.isSafeInteger(policy.timeoutMs) || policy.timeoutMs <= 0) {
    throw new HarnessError("INVALID_POLICY", "invalid typecheck policy: timeoutMs must be a positive integer");
  }
  if (policy.baseline !== null) {
    validateRelativePath(policy.baseline, "baseline");
  }
  if (!isPlainObject(policy.scopes)) {
    throw new HarnessError("INVALID_POLICY", "invalid typecheck policy: scopes must be an object");
  }
  const entries = Object.entries(policy.scopes);
  if (entries.length === 0) {
    throw new HarnessError("INVALID_POLICY", "typecheck policy must declare at least one scope");
  }
  for (const [name, argv] of entries) {
    if (!name || !name.trim() || name === "all") {
      throw new HarnessError("INVALID_POLICY", "scope names must be non-empty and cannot be all");
    }
    parseScopeArgv(argv);
  }
}

function selectedScopes(policy, scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => typeof scope !== "string" || !scope.trim())) {
    throw new HarnessError("INVALID_ARGUMENT", "scopes must be a non-empty string array");
  }
  if (scopes.includes("--update-baseline")) {
    throw new HarnessError("INVALID_ARGUMENT", "--update-baseline is not supported");
  }
  if (new Set(scopes).size !== scopes.length) {
    throw new HarnessError("INVALID_ARGUMENT", "scopes must not contain duplicates");
  }
  if (scopes.includes("all")) {
    if (scopes.length !== 1) throw new HarnessError("INVALID_ARGUMENT", "all must be selected alone");
    return Object.keys(policy.scopes);
  }
  for (const scope of scopes) {
    if (!Object.hasOwn(policy.scopes, scope)) throw new HarnessError("INVALID_ARGUMENT", `unknown scope: ${scope}`);
  }
  return scopes;
}

function isConfinedRelative(relative) {
  return Boolean(relative) && relative !== "." && relative !== ".." && !relative.startsWith("../") && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function resolveDiagnosticPath(source, rawRoot, realRoot) {
  if (path.isAbsolute(source)) {
    const resolved = path.resolve(source);
    try {
      const realSource = realpathSync(resolved);
      const fromReal = path.relative(realRoot, realSource).split(path.sep).join("/");
      if (isConfinedRelative(fromReal)) return fromReal;
    } catch {
      const fromReal = path.relative(realRoot, resolved).split(path.sep).join("/");
      if (isConfinedRelative(fromReal)) return fromReal;
      const fromRaw = path.relative(rawRoot, resolved).split(path.sep).join("/");
      if (isConfinedRelative(fromRaw)) return fromRaw;
    }
    throw new Error(`uncontrolled diagnostic path: ${source}`);
  }
  const resolved = path.resolve(realRoot, source);
  const relative = path.relative(realRoot, resolved).split(path.sep).join("/");
  if (!isConfinedRelative(relative)) {
    throw new Error(`uncontrolled diagnostic path: ${source}`);
  }
  try {
    const realSource = realpathSync(resolved);
    const fromReal = path.relative(realRoot, realSource).split(path.sep).join("/");
    if (!isConfinedRelative(fromReal)) {
      throw new Error(`uncontrolled diagnostic path: ${source}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return relative;
}

function parseOutput(stdout, rawRoot, realRoot, scope) {
  const diagnostics = []; let current = null;
  for (const raw of stdout.split(/\r?\n/)) {
    if (!raw) continue;
    const match = /^(.*)\((\d+),(\d+)\): error TS(\d+):\s*(.*)$/.exec(raw) || /^(.*):(\d+):(\d+) - error TS(\d+):\s*(.*)$/.exec(raw);
    if (match) {
      const source = match[1].replaceAll("\\", "/");
      const relative = resolveDiagnosticPath(source, rawRoot, realRoot);
      if (!SOURCE_EXTENSIONS.has(path.extname(relative))) throw new Error(`uncontrolled diagnostic path: ${source}`);
      const line = Number(match[2]); const column = Number(match[3]);
      if (line < 1 || column < 1) throw new Error("diagnostic positions must be positive");
      current = typeDiagnostic({ code: match[4], message: match[5], path: relative, line, column, scope });
      diagnostics.push(current); continue;
    }
    if (/^\s+\S/.test(raw) && current) { current.message += `\n${raw}`; continue; }
    throw new Error(`unrecognised compiler output: ${raw}`);
  }
  return diagnostics;
}

function compareStrings(a, b) {
  const left = a ?? "";
  const right = b ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

function signature(diagnostic) { return `${diagnostic.path}(line ${diagnostic.range.start.line}): ${diagnostic.code}`; }
function compareDiagnostics(a, b) {
  return (
    compareStrings(a.path, b.path) ||
    (a.range?.start.line ?? 0) - (b.range?.start.line ?? 0) ||
    (a.range?.start.column ?? 0) - (b.range?.start.column ?? 0) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.scope, b.scope) ||
    compareStrings(a.message, b.message)
  );
}

export async function checkTypes(ctx, policy, requestedScopes) {
  let realRoot;
  let scopes;
  try {
    realRoot = await validateContext(ctx);
    validPolicy(policy);
    scopes = selectedScopes(policy, requestedScopes);
    if (policy.baseline !== null && typeof ctx.readAfter !== "function") {
      throw new HarnessError("INVALID_ARGUMENT", "check context must provide readAfter when baseline is configured");
    }
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "INVALID_ARGUMENT";
    return emptyResult([toolError(code, String(error.message || error))]);
  }

  const rawRoot = path.resolve(ctx.root);
  const result = emptyResult(); const baselineHits = new Set();
  const preflight = new Map();
  for (const scope of scopes) {
    try {
      const inspection = await inspectProject(ctx.root, policy.scopes[scope]);
      preflight.set(scope, { errors: inspection.errors, code: "CONFIG_ERROR", tscBin: inspection.tscBin ?? null });
    } catch (error) {
      const code = error instanceof HarnessError && error.code ? error.code : "CONFIG_ERROR";
      preflight.set(scope, { errors: [error.message], code, tscBin: null });
    }
  }
  if ([...preflight.values()].some((inspection) => inspection.errors.length)) {
    for (const scope of scopes) {
      const inspection = preflight.get(scope);
      if (inspection.errors.length) {
        result.diagnostics.push(...inspection.errors.map((message) => toolError(inspection.code || "CONFIG_ERROR", message, scope)));
        result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] });
      }
    }
    result.outcome = resultOutcome(result.diagnostics);
    return result;
  }
  let baseline;
  try { baseline = await readBaseline(ctx.root, policy.baseline, ctx.readAfter); }
  catch (error) { return emptyResult([toolError("BASELINE_ERROR", String(error.message))]); }
  for (const scope of scopes) {
    const argv = policy.scopes[scope];
    const execution = await runTsc(ctx.root, argv, policy.timeoutMs, preflight.get(scope)?.tscBin);
    result.executions.push({ scope, argv: execution.argv, status: execution.status, signal: execution.signal, error: execution.error, timedOut: execution.timedOut, stdout: execution.stdout, stderr: execution.stderr });
    if (execution.overflow) {
      result.diagnostics.push(toolError("OUTPUT_ERROR", "TypeScript process output exceeded limit", scope));
      result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] });
      continue;
    }
    if (execution.error || execution.timedOut || execution.signal || execution.stderr || ![0, 1, 2].includes(execution.status)) {
      result.diagnostics.push(toolError("PROCESS_ERROR", "TypeScript process did not produce a valid successful or diagnostic result", scope));
      result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] });
      continue;
    }
    let diagnostics;
    try { diagnostics = parseOutput(execution.stdout, rawRoot, realRoot, scope); }
    catch (error) { result.diagnostics.push(toolError("OUTPUT_ERROR", error.message, scope)); result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] }); continue; }
    if (execution.status === 0 && diagnostics.length > 0) {
      result.diagnostics.push(toolError("OUTPUT_ERROR", "TypeScript exited 0 despite emitting diagnostics", scope));
      result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] });
      continue;
    }
    if (execution.status !== 0 && diagnostics.length === 0) {
      result.diagnostics.push(toolError("PROCESS_ERROR", "TypeScript exited non-zero without diagnostics", scope));
      result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] });
      continue;
    }
    const scopeHits = [];
    for (const diagnostic of diagnostics) {
      const key = signature(diagnostic);
      if (baseline.has(key)) { baselineHits.add(key); scopeHits.push(key); } else result.diagnostics.push(diagnostic);
    }
    result.scopes.push({ name: scope, outcome: diagnostics.some((diagnostic) => !baseline.has(signature(diagnostic))) ? "violation" : "pass", baselineHits: [...new Set(scopeHits)].sort() });
  }
  result.baselineHits = [...baselineHits].sort();
  result.diagnostics.sort(compareDiagnostics);
  result.outcome = resultOutcome(result.diagnostics);
  return result;
}
