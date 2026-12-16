import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readPolicy, validateRelativePolicyPath } from "../read-policy.mjs";
import { HarnessError, resultOutcome, toolError } from "../result.mjs";
import { captureSnapshot } from "./capture.mjs";
import { prepareOfflineDependencies } from "./prepare.mjs";

const KNOWN_CHECKS = new Set(["typecheck", "expressions", "parameters"]);
const ALLOWED_RUN_OPTIONS = new Set([
  "repoRoot",
  "target",
  "base",
  "policyPath",
  "checks",
  "scopes",
  "prepareDependencies",
]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareStrings(a, b) {
  const left = a ?? "";
  const right = b ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareDiagnostics(a, b) {
  return (
    compareStrings(a.path, b.path) ||
    (a.range?.start.line ?? 0) - (b.range?.start.line ?? 0) ||
    (a.range?.start.column ?? 0) - (b.range?.start.column ?? 0) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.scope, b.scope) ||
    compareStrings(a.message, b.message)
  );
}

function runGitSimple(cwd, args) {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("error", () => resolve({ ok: false, stdout: "" }));
    child.on("close", (status, signal) => resolve({ ok: !signal && status === 0, stdout }));
  });
}

export async function readToolMetadata(packageRoot) {
  try {
    const lockBytes = await readFile(path.join(packageRoot, "pnpm-lock.yaml"));
    const lockHash = createHash("sha256").update(lockBytes).digest("hex");
    const revRes = await runGitSimple(packageRoot, ["rev-parse", "HEAD"]);
    const revision = revRes.ok && revRes.stdout.trim() ? revRes.stdout.trim() : null;
    let dirty = false;
    if (revision !== null) {
      const statusRes = await runGitSimple(packageRoot, [
        "status",
        "--porcelain",
        "--",
        "src",
        "package.json",
        "pnpm-lock.yaml",
        "README.md",
      ]);
      dirty = !statusRes.ok || statusRes.stdout.trim().length > 0;
    }
    return { revision, dirty, lockHash };
  } catch {
    return null;
  }
}

export function validateRunOptions(options) {
  if (!isPlainObject(options)) {
    throw new HarnessError("INVALID_ARGUMENT", "runChecks options must be a plain object");
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_RUN_OPTIONS.has(key)) {
      throw new HarnessError("INVALID_ARGUMENT", `unknown run option: ${key}`);
    }
  }
  if (typeof options.repoRoot !== "string" || !options.repoRoot.trim()) {
    throw new HarnessError("INVALID_ARGUMENT", "repoRoot must be a non-empty string");
  }
  if (typeof options.target !== "string" || !options.target.trim()) {
    throw new HarnessError("INVALID_ARGUMENT", "target must be a non-empty string");
  }
  if (options.base !== undefined && options.base !== null && (typeof options.base !== "string" || !options.base.trim())) {
    throw new HarnessError("INVALID_ARGUMENT", "base must be a non-empty string when provided");
  }
  const policyPath = validateRelativePolicyPath(options.policyPath, "policyPath", "INVALID_ARGUMENT");

  if (!Array.isArray(options.checks) || options.checks.length === 0) {
    throw new HarnessError("INVALID_ARGUMENT", "checks must be a non-empty array");
  }
  for (const check of options.checks) {
    if (typeof check !== "string" || !KNOWN_CHECKS.has(check)) {
      throw new HarnessError("INVALID_ARGUMENT", `unknown check: ${String(check)}`);
    }
  }
  if (new Set(options.checks).size !== options.checks.length) {
    throw new HarnessError("INVALID_ARGUMENT", "checks must not contain duplicates");
  }

  const scopes = options.scopes === undefined ? ["all"] : options.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some((scope) => typeof scope !== "string" || !scope.trim())) {
    throw new HarnessError("INVALID_ARGUMENT", "scopes must be a non-empty string array");
  }
  if (scopes.includes("--update-baseline")) {
    throw new HarnessError("INVALID_ARGUMENT", "--update-baseline is not supported");
  }
  if (new Set(scopes).size !== scopes.length) {
    throw new HarnessError("INVALID_ARGUMENT", "scopes must not contain duplicates");
  }
  if (scopes.includes("all") && scopes.length !== 1) {
    throw new HarnessError("INVALID_ARGUMENT", "scopes 'all' must be selected alone");
  }

  if (options.prepareDependencies !== "none" && options.prepareDependencies !== "offline-install") {
    throw new HarnessError("INVALID_ARGUMENT", `prepareDependencies must be 'none' or 'offline-install', got ${String(options.prepareDependencies)}`);
  }

  const wantsTypecheck = options.checks.includes("typecheck");
  if (wantsTypecheck && options.prepareDependencies !== "offline-install") {
    throw new HarnessError("INVALID_ARGUMENT", "prepareDependencies must be 'offline-install' when typecheck is selected");
  }
  if (!wantsTypecheck) {
    if (options.prepareDependencies !== "none") {
      throw new HarnessError("INVALID_ARGUMENT", "prepareDependencies must be 'none' when typecheck is not selected");
    }
    if (scopes.length !== 1 || scopes[0] !== "all") {
      throw new HarnessError("INVALID_ARGUMENT", "scopes must be ['all'] when typecheck is not selected");
    }
  }

  return {
    repoRoot: options.repoRoot,
    target: options.target,
    base: options.base ?? null,
    policyPath,
    checks: [...options.checks],
    scopes: [...scopes],
    prepareDependencies: options.prepareDependencies,
  };
}

function normaliseCheckResult(checkId, raw) {
  const diagnostics = Array.isArray(raw?.diagnostics) ? [...raw.diagnostics].sort(compareDiagnostics) : [];
  return {
    id: raw?.id ?? checkId,
    outcome: raw?.outcome ?? resultOutcome(diagnostics),
    diagnostics,
    baselineHits: Array.isArray(raw?.baselineHits) ? [...raw.baselineHits] : [],
    scopes: Array.isArray(raw?.scopes) ? raw.scopes : [],
    executions: Array.isArray(raw?.executions) ? raw.executions : [],
    filesExamined: raw?.filesExamined ?? null,
  };
}

export function buildRunReport({ diagnostics = [], snapshot = null, tool = null, checks = [] }) {
  const sortedDiagnostics = [...diagnostics].sort(compareDiagnostics);
  let outcome = resultOutcome(sortedDiagnostics);
  if (outcome !== "tool-error") {
    if (checks.some((check) => check.outcome === "tool-error" || check.diagnostics.some((d) => d.kind === "tool-error"))) {
      outcome = "tool-error";
    } else if (
      outcome === "violation" ||
      checks.some((check) => check.outcome === "violation" || check.diagnostics.some((d) => d.kind === "violation"))
    ) {
      outcome = "violation";
    }
  }
  return {
    schemaVersion: 1,
    outcome,
    diagnostics: sortedDiagnostics,
    snapshot,
    tool,
    checks,
  };
}

function toToolError(error, defaultCode = "UNEXPECTED_ERROR") {
  const code = error instanceof HarnessError && error.code ? error.code : defaultCode;
  return toolError(code, String(error?.message || error));
}

export async function runWithSnapshotSession(options, { packageRoot, resolveRunner }) {
  const tool = await readToolMetadata(packageRoot);

  let validated;
  try {
    validated = validateRunOptions(options);
  } catch (error) {
    return buildRunReport({ diagnostics: [toToolError(error, "INVALID_ARGUMENT")], snapshot: null, tool, checks: [] });
  }

  let ctx;
  try {
    ctx = await captureSnapshot({
      repoRoot: validated.repoRoot,
      target: validated.target,
      base: validated.base,
    });
  } catch (error) {
    return buildRunReport({ diagnostics: [toToolError(error, "INVALID_ARGUMENT")], snapshot: null, tool, checks: [] });
  }

  const sessionDiagnostics = [];
  const checkResults = [];
  let snapshotMeta = null;

  try {
    await ctx.recheck();

    const { policy, policyHash } = await readPolicy(ctx, validated.policyPath, validated.checks);
    ctx.policyHash = policyHash;
    snapshotMeta = {
      baseRevision: ctx.baseRevision,
      targetIdentity: ctx.targetIdentity,
      policyHash,
    };

    if (validated.checks.includes("typecheck")) {
      const declaredScopes = policy.typecheck.scopes;
      if (!(validated.scopes.length === 1 && validated.scopes[0] === "all")) {
        for (const scope of validated.scopes) {
          if (!Object.hasOwn(declaredScopes, scope)) {
            throw new HarnessError("INVALID_ARGUMENT", `unknown scope: ${scope}`);
          }
        }
      }
    }

    const runners = new Map();
    for (const checkId of validated.checks) {
      runners.set(checkId, await resolveRunner(checkId));
    }

    if (validated.prepareDependencies === "offline-install") {
      await prepareOfflineDependencies(ctx, { packageRoot });
    }

    for (const checkId of validated.checks) {
      const runner = runners.get(checkId);
      try {
        const result = await runner(ctx, policy, validated.scopes);
        checkResults.push(normaliseCheckResult(checkId, result));
      } catch (error) {
        const diag = toToolError(error, "UNEXPECTED_ERROR");
        checkResults.push(
          normaliseCheckResult(checkId, {
            id: checkId,
            outcome: "tool-error",
            diagnostics: [diag],
            baselineHits: [],
            scopes: [],
            executions: [],
            filesExamined: null,
          })
        );
      }
    }

    await ctx.recheck();
  } catch (error) {
    sessionDiagnostics.push(toToolError(error, "UNEXPECTED_ERROR"));
  } finally {
    try {
      await ctx.cleanup();
    } catch (cleanupError) {
      sessionDiagnostics.push(toToolError(cleanupError, "CLEANUP_FAILED"));
    }
  }

  return buildRunReport({
    diagnostics: sessionDiagnostics,
    snapshot: snapshotMeta,
    tool,
    checks: checkResults,
  });
}
