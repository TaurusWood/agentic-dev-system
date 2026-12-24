import { createHash } from "node:crypto";
import path from "node:path";
import { validateDependenciesPolicy } from "./dependencies/policy.mjs";
import { resolveExpressionPlan } from "./expressions/policy.mjs";
import { validateParametersPolicy } from "./parameters/policy.mjs";
import { validatePracticesPolicy } from "./practices/policy.mjs";
import { HarnessError } from "./result.mjs";
import { validateStructurePolicy } from "./structure/policy.mjs";
import { parseScopeArgv } from "./typecheck/inspect-project.mjs";

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "version",
  "typecheck",
  "expressions",
  "parameters",
  "structure",
  "practices",
  "dependencies",
  "probe",
  "guardTests",
]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function validateRelativePolicyPath(value, label = "policyPath", code = "INVALID_ARGUMENT") {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new HarnessError(code, `${label} must be a non-empty relative path`);
  }
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new HarnessError(code, `${label} must be a relative path`);
  }
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalised || normalised === "." || path.posix.isAbsolute(normalised) || normalised.split("/").includes("..")) {
    throw new HarnessError(code, `${label} must not escape repository root`);
  }
  return normalised;
}

function validateTypecheckPolicy(policy) {
  if (!isPlainObject(policy)) {
    throw new HarnessError("INVALID_POLICY", "typecheck policy must be an object");
  }
  if (Object.keys(policy).some((key) => !["baseline", "timeoutMs", "scopes"].includes(key))) {
    throw new HarnessError("INVALID_POLICY", "typecheck policy contains unknown field");
  }
  if (!Object.hasOwn(policy, "baseline") || !Object.hasOwn(policy, "timeoutMs") || !Object.hasOwn(policy, "scopes")) {
    throw new HarnessError("INVALID_POLICY", "typecheck policy missing required field");
  }
  if (!Number.isSafeInteger(policy.timeoutMs) || policy.timeoutMs <= 0) {
    throw new HarnessError("INVALID_POLICY", "typecheck.timeoutMs must be a positive integer");
  }
  if (policy.baseline !== null) {
    validateRelativePolicyPath(policy.baseline, "typecheck.baseline", "INVALID_POLICY");
  }
  if (!isPlainObject(policy.scopes)) {
    throw new HarnessError("INVALID_POLICY", "typecheck.scopes must be an object");
  }
  const entries = Object.entries(policy.scopes);
  if (entries.length === 0) {
    throw new HarnessError("INVALID_POLICY", "typecheck.scopes must declare at least one scope");
  }
  for (const [name, argv] of entries) {
    if (!name || !name.trim() || name === "all") {
      throw new HarnessError("INVALID_POLICY", "typecheck scope names must be non-empty and cannot be 'all'");
    }
    parseScopeArgv(argv);
  }
}

export async function readPolicy(ctx, policyPath, checks) {
  const normalisedPath = validateRelativePolicyPath(policyPath, "policyPath", "INVALID_ARGUMENT");
  const bytes = await ctx.readAfter(normalisedPath);
  if (bytes === null) {
    throw new HarnessError("INVALID_POLICY", `policy file not found in captured snapshot: ${normalisedPath}`);
  }
  let policy;
  try {
    policy = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new HarnessError("INVALID_POLICY", `invalid JSON in policy file ${normalisedPath}: ${error.message}`);
  }
  if (!isPlainObject(policy)) {
    throw new HarnessError("INVALID_POLICY", "policy root must be a JSON object");
  }
  for (const key of Object.keys(policy)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `unknown top-level policy field: ${key}`);
    }
  }
  if (policy.version !== 1) {
    throw new HarnessError("INVALID_POLICY", `unsupported policy version: ${String(policy.version)}`);
  }

  const wantsTypecheck = checks.includes("typecheck");
  if (policy.typecheck === undefined || policy.typecheck === null) {
    if (wantsTypecheck) {
      throw new HarnessError("INVALID_POLICY", "policy.typecheck is required when typecheck is selected");
    }
  } else {
    validateTypecheckPolicy(policy.typecheck);
  }

  const wantsExpressions = checks.includes("expressions");
  if (policy.expressions === undefined) {
    if (wantsExpressions) {
      throw new HarnessError("INVALID_POLICY", "policy.expressions is required when expressions is selected");
    }
  } else {
    resolveExpressionPlan(policy.expressions, {
      required: wantsExpressions,
      afterFiles: wantsExpressions ? ctx.afterFiles : null,
    });
  }

  const wantsParameters = checks.includes("parameters");
  if (policy.parameters === undefined) {
    if (wantsParameters) {
      throw new HarnessError("INVALID_POLICY", "policy.parameters is required when parameters is selected");
    }
  } else {
    validateParametersPolicy(policy.parameters, { required: wantsParameters });
  }

  const wantsStructure = checks.includes("structure");
  if (policy.structure === undefined) {
    if (wantsStructure) {
      throw new HarnessError("INVALID_POLICY", "policy.structure is required when structure is selected");
    }
  } else {
    validateStructurePolicy(policy.structure, { required: wantsStructure });
  }

  const wantsPractices = checks.includes("practices");
  if (policy.practices === undefined) {
    if (wantsPractices) {
      throw new HarnessError("INVALID_POLICY", "policy.practices is required when practices is selected");
    }
  } else {
    validatePracticesPolicy(policy.practices, { required: wantsPractices });
  }

  const wantsDependencies = checks.includes("dependencies");
  if (policy.dependencies === undefined) {
    if (wantsDependencies) {
      throw new HarnessError("INVALID_POLICY", "policy.dependencies is required when dependencies is selected");
    }
  } else {
    validateDependenciesPolicy(policy.dependencies, { required: wantsDependencies });
  }

  const policyHash = createHash("sha256").update(bytes).digest("hex");
  return { policy, policyHash };
}
