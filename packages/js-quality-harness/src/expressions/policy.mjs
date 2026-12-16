import path from "node:path";
import { HarnessError } from "../result.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";

export const ALLOWED_EXPRESSION_RULES = new Set([
  "no-nested-ternary",
  "harness/no-mixed-conditional",
  "harness/no-conditional-object",
]);

export const ALLOWED_EXPRESSION_MODES = new Set([
  "full-file",
  "changed-expression",
]);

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
 * Validate expression policy entries and optionally resolve per-file rule/mode assignments
 * against captured `afterFiles` (detecting conflicting modes on the same matched file).
 */
export function resolveExpressionPlan(expressions, { required = true, afterFiles = null } = {}) {
  if (!Array.isArray(expressions)) {
    throw new HarnessError("INVALID_POLICY", "policy.expressions must be an array");
  }
  if (required && expressions.length === 0) {
    throw new HarnessError(
      "INVALID_POLICY",
      "policy.expressions must be non-empty when expressions check is selected"
    );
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

  if (!Array.isArray(afterFiles)) {
    return null;
  }

  const fileRuleModes = new Map();
  for (const fileEntry of afterFiles) {
    const relPath = fileEntry.path;
    for (const entry of expressions) {
      if (!matchesEslintGlobs(relPath, entry.files, entry.ignores)) continue;
      let ruleModes = fileRuleModes.get(relPath);
      if (!ruleModes) {
        ruleModes = new Map();
        fileRuleModes.set(relPath, ruleModes);
      }
      const existingMode = ruleModes.get(entry.rule);
      if (existingMode !== undefined && existingMode !== entry.mode) {
        throw new HarnessError(
          "INVALID_POLICY",
          `conflicting expression modes (${existingMode} vs ${entry.mode}) for rule '${entry.rule}' on '${relPath}'`
        );
      }
      ruleModes.set(entry.rule, entry.mode);
    }
  }
  return fileRuleModes;
}
