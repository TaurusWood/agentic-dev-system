import path from "node:path";
import { resultOutcome, toolError, typeDiagnostic } from "../result.mjs";
import { inspectProject, parseScopeArgv } from "./inspect-project.mjs";
import { readBaseline } from "./read-baseline.mjs";
import { runTsc } from "./run-tsc.mjs";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function emptyResult(diagnostics = []) {
  return { id: "typecheck", outcome: resultOutcome(diagnostics), diagnostics, baselineHits: [], scopes: [], executions: [], filesExamined: null };
}

function validPolicy(policy) {
  if (!policy || typeof policy !== "object" || !Number.isInteger(policy.timeoutMs) || policy.timeoutMs <= 0 || !policy.scopes || typeof policy.scopes !== "object" || Array.isArray(policy.scopes)) throw new Error("invalid typecheck policy");
  if (Object.keys(policy).some((key) => !["baseline", "timeoutMs", "scopes"].includes(key))) throw new Error("invalid typecheck policy field");
  if (!(policy.baseline === null || typeof policy.baseline === "string")) throw new Error("baseline must be a relative path or null");
  const entries = Object.entries(policy.scopes);
  if (entries.length === 0) throw new Error("typecheck policy must declare at least one scope");
  for (const [name, argv] of entries) {
    if (!name || name === "all") throw new Error("scope names must be non-empty and cannot be all");
    parseScopeArgv(argv);
  }
}

function selectedScopes(policy, scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0 || new Set(scopes).size !== scopes.length) throw new Error("scopes must be a non-empty unique array");
  if (scopes.includes("--update-baseline")) throw new Error("--update-baseline is not supported");
  if (scopes.includes("all")) { if (scopes.length !== 1) throw new Error("all must be selected alone"); return Object.keys(policy.scopes); }
  for (const scope of scopes) if (typeof scope !== "string" || !Object.hasOwn(policy.scopes, scope)) throw new Error(`unknown scope: ${scope}`);
  return scopes;
}

function parseOutput(stdout, root, scope) {
  const diagnostics = []; let current = null;
  for (const raw of stdout.split(/\r?\n/)) {
    if (!raw) continue;
    const match = /^(.*)\((\d+),(\d+)\): error TS(\d+):\s*(.*)$/.exec(raw) || /^(.*):(\d+):(\d+) - error TS(\d+):\s*(.*)$/.exec(raw);
    if (match) {
      const source = match[1].replaceAll("\\", "/");
      const absolute = path.resolve(root, source);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (relative.startsWith("../") || path.isAbsolute(relative) || !SOURCE_EXTENSIONS.has(path.extname(relative))) throw new Error(`uncontrolled diagnostic path: ${source}`);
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

function signature(diagnostic) { return `${diagnostic.path}(line ${diagnostic.range.start.line}): ${diagnostic.code}`; }
function compareDiagnostics(a, b) { return `${a.path}\0${a.range?.start.line || 0}\0${a.code}`.localeCompare(`${b.path}\0${b.range?.start.line || 0}\0${b.code}`); }

export async function checkTypes(ctx, policy, requestedScopes) {
  let scopes;
  try { validPolicy(policy); scopes = selectedScopes(policy, requestedScopes); }
  catch (error) { return emptyResult([toolError(String(error.message).includes("update-baseline") ? "INVALID_ARGUMENT" : String(error.message).startsWith("invalid typecheck") || String(error.message).includes("scope") || String(error.message).includes("policy") ? "INVALID_POLICY" : "BASELINE_ERROR", String(error.message))]); }

  const result = emptyResult(); const baselineHits = new Set();
  const preflight = new Map();
  for (const scope of scopes) {
    try { preflight.set(scope, await inspectProject(ctx.root, policy.scopes[scope])); }
    catch (error) { preflight.set(scope, { errors: [error.message] }); }
  }
  if ([...preflight.values()].some((inspection) => inspection.errors.length)) {
    for (const scope of scopes) {
      const inspection = preflight.get(scope);
      if (inspection.errors.length) {
        result.diagnostics.push(...inspection.errors.map((message) => toolError("CONFIG_ERROR", message, scope)));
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
    const execution = await runTsc(ctx.root, argv, policy.timeoutMs);
    result.executions.push({ scope, argv: execution.argv, status: execution.status, signal: execution.signal, error: execution.error, timedOut: execution.timedOut, stdout: execution.stdout, stderr: execution.stderr });
    let diagnostics;
    try { diagnostics = parseOutput(execution.stdout, ctx.root, scope); }
    catch (error) { result.diagnostics.push(toolError("OUTPUT_ERROR", error.message, scope)); result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] }); continue; }
    const processFailure = execution.error || execution.signal || execution.timedOut || execution.overflow || execution.stderr || ![0, 1, 2].includes(execution.status) || (execution.status === 0 && diagnostics.length > 0) || (execution.status !== 0 && diagnostics.length === 0);
    if (processFailure) { result.diagnostics.push(toolError(execution.overflow || diagnostics.length > 0 ? "OUTPUT_ERROR" : "PROCESS_ERROR", "TypeScript process did not produce a valid successful or diagnostic result", scope)); result.scopes.push({ name: scope, outcome: "tool-error", baselineHits: [] }); continue; }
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
