import { createHash } from "node:crypto";
import path from "node:path";
import { HarnessError } from "./result.mjs";
import { parseScopeArgv } from "./typecheck/inspect-project.mjs";

const ALLOWED_TOP_LEVEL_KEYS = new Set(["version", "typecheck", "expressions", "parameters"]);
const ALLOWED_EXPRESSION_RULES = new Set([
  "no-nested-ternary",
  "harness/no-mixed-conditional",
  "harness/no-conditional-object",
]);
const ALLOWED_EXPRESSION_MODES = new Set(["full-file", "changed-expression"]);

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

function validateGlobArray(value, label, { allowEmpty }) {
  if (!Array.isArray(value)) {
    throw new HarnessError("INVALID_POLICY", `${label} must be an array`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a non-empty array`);
  }
  for (const item of value) {
    validateRelativePolicyPath(item, label, "INVALID_POLICY");
  }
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

function validateExpressionsPolicy(expressions, required) {
  if (!Array.isArray(expressions)) {
    throw new HarnessError("INVALID_POLICY", "policy.expressions must be an array");
  }
  if (required && expressions.length === 0) {
    throw new HarnessError("INVALID_POLICY", "policy.expressions must be non-empty when expressions check is selected");
  }
  for (const entry of expressions) {
    if (!isPlainObject(entry)) {
      throw new HarnessError("INVALID_POLICY", "each expressions entry must be an object");
    }
    if (Object.keys(entry).some((key) => !["rule", "mode", "files", "ignores"].includes(key))) {
      throw new HarnessError("INVALID_POLICY", "expressions entry contains unknown field");
    }
    if (
      !Object.hasOwn(entry, "rule") ||
      !Object.hasOwn(entry, "mode") ||
      !Object.hasOwn(entry, "files") ||
      !Object.hasOwn(entry, "ignores")
    ) {
      throw new HarnessError("INVALID_POLICY", "expressions entry missing required field");
    }
    if (typeof entry.rule !== "string" || !ALLOWED_EXPRESSION_RULES.has(entry.rule)) {
      throw new HarnessError("INVALID_POLICY", `unsupported expression rule: ${String(entry.rule)}`);
    }
    if (typeof entry.mode !== "string" || !ALLOWED_EXPRESSION_MODES.has(entry.mode)) {
      throw new HarnessError("INVALID_POLICY", `invalid expression mode: ${String(entry.mode)}`);
    }
    validateGlobArray(entry.files, "expressions.files", { allowEmpty: false });
    validateGlobArray(entry.ignores, "expressions.ignores", { allowEmpty: true });
  }
}

function validateParametersPolicy(parameters, required) {
  if (parameters === null) {
    if (required) {
      throw new HarnessError("INVALID_POLICY", "policy.parameters must not be null when parameters check is selected");
    }
    return;
  }
  if (!isPlainObject(parameters)) {
    throw new HarnessError("INVALID_POLICY", "policy.parameters must be an object or null");
  }
  if (Object.keys(parameters).some((key) => !["files", "ignores", "limit"].includes(key))) {
    throw new HarnessError("INVALID_POLICY", "parameters policy contains unknown field");
  }
  if (!Object.hasOwn(parameters, "files") || !Object.hasOwn(parameters, "ignores") || !Object.hasOwn(parameters, "limit")) {
    throw new HarnessError("INVALID_POLICY", "parameters policy missing required field");
  }
  validateGlobArray(parameters.files, "parameters.files", { allowEmpty: false });
  validateGlobArray(parameters.ignores, "parameters.ignores", { allowEmpty: true });
  if (!Number.isSafeInteger(parameters.limit) || parameters.limit < 0) {
    throw new HarnessError("INVALID_POLICY", "parameters.limit must be a non-negative integer");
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
    validateExpressionsPolicy(policy.expressions, wantsExpressions);
  }

  const wantsParameters = checks.includes("parameters");
  if (policy.parameters === undefined) {
    if (wantsParameters) {
      throw new HarnessError("INVALID_POLICY", "policy.parameters is required when parameters is selected");
    }
  } else {
    validateParametersPolicy(policy.parameters, wantsParameters);
  }

  const policyHash = createHash("sha256").update(bytes).digest("hex");
  return { policy, policyHash };
}
