import path from "node:path";
import { HarnessError } from "../result.mjs";

const ALLOWED_TOP_KEYS = new Set(["files", "ignores", "rules"]);
const ALLOWED_RULE_KEYS = new Set([
  "oneComponentPerFile",
  "maxFileLines",
  "maxFunctionLines",
  "complexity",
  "maxDepth",
  "maxComponentProps",
  "maxUseState",
  "noInlineSvg",
]);
const ALLOWED_NO_INLINE_SVG_KEYS = new Set(["enabled", "files", "ignores"]);

export const DEFAULT_STRUCTURE_RULES = Object.freeze({
  oneComponentPerFile: true,
  maxFileLines: 250,
  maxFunctionLines: 80,
  complexity: 15,
  maxDepth: 2,
  maxComponentProps: 8,
  maxUseState: 3,
  noInlineSvg: Object.freeze({
    enabled: true,
    files: Object.freeze(["**/*.tsx"]),
    ignores: Object.freeze([]),
  }),
});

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

function validateIntOrDisabled(value, label, { min, defaultValue }) {
  if (value === undefined) return defaultValue;
  if (value === false || value === null) return null;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new HarnessError("INVALID_POLICY", `${label} must be an integer >= ${min}, false, or null`);
  }
  return value;
}

function validateNoInlineSvg(value) {
  const defaultFiles = [...DEFAULT_STRUCTURE_RULES.noInlineSvg.files];
  if (value === undefined || value === true) {
    return { enabled: true, files: defaultFiles, ignores: [] };
  }
  if (value === false || value === null) {
    return { enabled: false, files: defaultFiles, ignores: [] };
  }
  if (!isPlainObject(value)) {
    throw new HarnessError("INVALID_POLICY", "structure.rules.noInlineSvg must be a boolean, null, or object");
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_NO_INLINE_SVG_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `structure.rules.noInlineSvg contains unknown field: ${key}`);
    }
  }
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") {
    throw new HarnessError("INVALID_POLICY", "structure.rules.noInlineSvg.enabled must be a boolean");
  }
  const files = value.files === undefined ? defaultFiles : value.files;
  validateGlobArray(files, "structure.rules.noInlineSvg.files", { allowEmpty: false });
  const ignores = value.ignores === undefined ? [] : value.ignores;
  validateGlobArray(ignores, "structure.rules.noInlineSvg.ignores", { allowEmpty: true });
  return { enabled, files: [...files], ignores: [...ignores] };
}

/**
 * Validate and normalise the `structure` section of a quality policy.
 * Returns defaults for omitted rule entries while rejecting unknown fields or invalid thresholds.
 */
export function validateStructurePolicy(structure, { required = true } = {}) {
  if (structure === undefined || structure === null) {
    if (required) {
      throw new HarnessError("INVALID_POLICY", "policy.structure must not be null when structure check is selected");
    }
    return null;
  }
  if (!isPlainObject(structure)) {
    throw new HarnessError("INVALID_POLICY", "policy.structure must be an object or null");
  }
  for (const key of Object.keys(structure)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `structure policy contains unknown field: ${key}`);
    }
  }
  if (!Object.hasOwn(structure, "files")) {
    throw new HarnessError("INVALID_POLICY", "structure policy missing required field: files");
  }
  validateGlobArray(structure.files, "structure.files", { allowEmpty: false });
  const ignores = structure.ignores === undefined ? [] : structure.ignores;
  validateGlobArray(ignores, "structure.ignores", { allowEmpty: true });

  const rawRules = structure.rules === undefined ? {} : structure.rules;
  if (!isPlainObject(rawRules)) {
    throw new HarnessError("INVALID_POLICY", "structure.rules must be an object");
  }
  for (const key of Object.keys(rawRules)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `structure.rules contains unknown field: ${key}`);
    }
  }

  const oneComponentPerFile =
    rawRules.oneComponentPerFile === undefined
      ? DEFAULT_STRUCTURE_RULES.oneComponentPerFile
      : rawRules.oneComponentPerFile;
  if (typeof oneComponentPerFile !== "boolean") {
    throw new HarnessError("INVALID_POLICY", "structure.rules.oneComponentPerFile must be a boolean");
  }

  const rules = {
    oneComponentPerFile,
    maxFileLines: validateIntOrDisabled(rawRules.maxFileLines, "structure.rules.maxFileLines", {
      min: 1,
      defaultValue: DEFAULT_STRUCTURE_RULES.maxFileLines,
    }),
    maxFunctionLines: validateIntOrDisabled(rawRules.maxFunctionLines, "structure.rules.maxFunctionLines", {
      min: 1,
      defaultValue: DEFAULT_STRUCTURE_RULES.maxFunctionLines,
    }),
    complexity: validateIntOrDisabled(rawRules.complexity, "structure.rules.complexity", {
      min: 1,
      defaultValue: DEFAULT_STRUCTURE_RULES.complexity,
    }),
    maxDepth: validateIntOrDisabled(rawRules.maxDepth, "structure.rules.maxDepth", {
      min: 1,
      defaultValue: DEFAULT_STRUCTURE_RULES.maxDepth,
    }),
    maxComponentProps: validateIntOrDisabled(rawRules.maxComponentProps, "structure.rules.maxComponentProps", {
      min: 1,
      defaultValue: DEFAULT_STRUCTURE_RULES.maxComponentProps,
    }),
    maxUseState: validateIntOrDisabled(rawRules.maxUseState, "structure.rules.maxUseState", {
      min: 0,
      defaultValue: DEFAULT_STRUCTURE_RULES.maxUseState,
    }),
    noInlineSvg: validateNoInlineSvg(rawRules.noInlineSvg),
  };

  const hasEnabledRule =
    rules.oneComponentPerFile ||
    rules.maxFileLines !== null ||
    rules.maxFunctionLines !== null ||
    rules.complexity !== null ||
    rules.maxDepth !== null ||
    rules.maxComponentProps !== null ||
    rules.maxUseState !== null ||
    rules.noInlineSvg.enabled;

  if (required && !hasEnabledRule) {
    throw new HarnessError("INVALID_POLICY", "structure policy must enable at least one rule");
  }

  return {
    files: [...structure.files],
    ignores: [...ignores],
    rules,
  };
}
