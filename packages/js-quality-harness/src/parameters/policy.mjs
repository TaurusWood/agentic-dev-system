import path from "node:path";
import { HarnessError } from "../result.mjs";

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateGlobPath(value, label) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a non-empty relative path`);
  }
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a relative path`);
  }
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalised || normalised === "." || path.posix.isAbsolute(normalised) || normalised.split("/").includes("..")) {
    throw new HarnessError("INVALID_POLICY", `${label} must not escape repository root`);
  }
}

function validateGlobArray(value, label, { allowEmpty }) {
  if (!Array.isArray(value)) {
    throw new HarnessError("INVALID_POLICY", `${label} must be an array`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a non-empty array`);
  }
  for (const item of value) {
    validateGlobPath(item, label);
  }
}

/**
 * Validate the `parameters` section of a quality policy.
 * Enforces `{ files, ignores, limit }` with non-empty relative globs and non-negative integer limit.
 */
export function validateParametersPolicy(parameters, { required = true } = {}) {
  if (parameters === null) {
    if (required) {
      throw new HarnessError("INVALID_POLICY", "policy.parameters must not be null when parameters check is selected");
    }
    return null;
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
  return parameters;
}
