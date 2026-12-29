import path from "node:path";
import { HarnessError } from "../result.mjs";

const ALLOWED_TOP_KEYS = new Set(["files", "ignores", "rules"]);
const ALLOWED_RULE_KEYS = new Set([
  "noSilentCatch",
  "conditionInputs",
  "cognitiveComplexity",
  "maxCommentLines",
  "banTsComment",
  "noNestedComponent",
  "noArrayIndexKey",
  "noRenderRefAccess",
  "noTimerAbuse",
  "noSkippedTests",
  "noGenericUtilFiles",
]);
const ALLOWED_SCOPED_BOOL_KEYS = new Set(["enabled", "files", "ignores"]);

export const DEFAULT_PRACTICES_RULES = Object.freeze({
  noSilentCatch: true,
  conditionInputs: 4,
  cognitiveComplexity: 15,
  maxCommentLines: 10,
  banTsComment: true,
  noNestedComponent: true,
  noArrayIndexKey: true,
  noRenderRefAccess: true,
  noTimerAbuse: true,
  noSkippedTests: Object.freeze({
    enabled: true,
    files: Object.freeze(["**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}"]),
    ignores: Object.freeze([]),
  }),
  noGenericUtilFiles: true,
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

function validateBoolRule(value, label, defaultValue) {
  if (value === undefined) return defaultValue;
  if (value === null || value === false) return false;
  if (typeof value !== "boolean") {
    throw new HarnessError("INVALID_POLICY", `${label} must be a boolean or null`);
  }
  return value;
}

function validateIntOrDisabled(value, label, { min, defaultValue }) {
  if (value === undefined) return defaultValue;
  if (value === false || value === null) return null;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new HarnessError("INVALID_POLICY", `${label} must be an integer >= ${min}, false, or null`);
  }
  return value;
}

function validateNoSkippedTests(value) {
  const defaultFiles = [...DEFAULT_PRACTICES_RULES.noSkippedTests.files];
  if (value === undefined || value === true) {
    return { enabled: true, files: defaultFiles, ignores: [], hasExplicitFiles: false };
  }
  if (value === false || value === null) {
    return { enabled: false, files: defaultFiles, ignores: [], hasExplicitFiles: false };
  }
  if (!isPlainObject(value)) {
    throw new HarnessError("INVALID_POLICY", "practices.rules.noSkippedTests must be a boolean, null, or object");
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWED_SCOPED_BOOL_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `practices.rules.noSkippedTests contains unknown field: ${key}`);
    }
  }
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") {
    throw new HarnessError("INVALID_POLICY", "practices.rules.noSkippedTests.enabled must be a boolean");
  }
  const hasExplicitFiles = value.files !== undefined;
  const files = hasExplicitFiles ? value.files : defaultFiles;
  validateGlobArray(files, "practices.rules.noSkippedTests.files", { allowEmpty: false });
  const ignores = value.ignores === undefined ? [] : value.ignores;
  validateGlobArray(ignores, "practices.rules.noSkippedTests.ignores", { allowEmpty: true });
  return { enabled, files: [...files], ignores: [...ignores], hasExplicitFiles };
}

export function validatePracticesPolicy(practices, { required = true } = {}) {
  if (practices === undefined || practices === null) {
    if (required) {
      throw new HarnessError("INVALID_POLICY", "policy.practices must not be null when practices check is selected");
    }
    return null;
  }
  if (!isPlainObject(practices)) {
    throw new HarnessError("INVALID_POLICY", "policy.practices must be an object or null");
  }
  for (const key of Object.keys(practices)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `practices policy contains unknown field: ${key}`);
    }
  }
  if (!Object.hasOwn(practices, "files")) {
    throw new HarnessError("INVALID_POLICY", "practices policy missing required field: files");
  }
  validateGlobArray(practices.files, "practices.files", { allowEmpty: false });
  const ignores = practices.ignores === undefined ? [] : practices.ignores;
  validateGlobArray(ignores, "practices.ignores", { allowEmpty: true });

  const rawRules = practices.rules === undefined ? {} : practices.rules;
  if (!isPlainObject(rawRules)) {
    throw new HarnessError("INVALID_POLICY", "practices.rules must be an object");
  }
  for (const key of Object.keys(rawRules)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `practices.rules contains unknown field: ${key}`);
    }
  }

  const rules = {
    noSilentCatch: validateBoolRule(rawRules.noSilentCatch, "practices.rules.noSilentCatch", DEFAULT_PRACTICES_RULES.noSilentCatch),
    conditionInputs: validateIntOrDisabled(rawRules.conditionInputs, "practices.rules.conditionInputs", {
      min: 1,
      defaultValue: DEFAULT_PRACTICES_RULES.conditionInputs,
    }),
    cognitiveComplexity: validateIntOrDisabled(rawRules.cognitiveComplexity, "practices.rules.cognitiveComplexity", {
      min: 1,
      defaultValue: DEFAULT_PRACTICES_RULES.cognitiveComplexity,
    }),
    maxCommentLines: validateIntOrDisabled(rawRules.maxCommentLines, "practices.rules.maxCommentLines", {
      min: 1,
      defaultValue: DEFAULT_PRACTICES_RULES.maxCommentLines,
    }),
    banTsComment: validateBoolRule(rawRules.banTsComment, "practices.rules.banTsComment", DEFAULT_PRACTICES_RULES.banTsComment),
    noNestedComponent: validateBoolRule(rawRules.noNestedComponent, "practices.rules.noNestedComponent", DEFAULT_PRACTICES_RULES.noNestedComponent),
    noArrayIndexKey: validateBoolRule(rawRules.noArrayIndexKey, "practices.rules.noArrayIndexKey", DEFAULT_PRACTICES_RULES.noArrayIndexKey),
    noRenderRefAccess: validateBoolRule(rawRules.noRenderRefAccess, "practices.rules.noRenderRefAccess", DEFAULT_PRACTICES_RULES.noRenderRefAccess),
    noTimerAbuse: validateBoolRule(rawRules.noTimerAbuse, "practices.rules.noTimerAbuse", DEFAULT_PRACTICES_RULES.noTimerAbuse),
    noSkippedTests: validateNoSkippedTests(rawRules.noSkippedTests),
    noGenericUtilFiles: validateBoolRule(rawRules.noGenericUtilFiles, "practices.rules.noGenericUtilFiles", DEFAULT_PRACTICES_RULES.noGenericUtilFiles),
  };

  const hasEnabled =
    rules.noSilentCatch ||
    rules.conditionInputs !== null ||
    rules.cognitiveComplexity !== null ||
    rules.maxCommentLines !== null ||
    rules.banTsComment ||
    rules.noNestedComponent ||
    rules.noArrayIndexKey ||
    rules.noRenderRefAccess ||
    rules.noTimerAbuse ||
    rules.noSkippedTests.enabled ||
    rules.noGenericUtilFiles;

  if (required && !hasEnabled) {
    throw new HarnessError("INVALID_POLICY", "practices policy must enable at least one rule");
  }

  return {
    files: [...practices.files],
    ignores: [...ignores],
    rules,
  };
}
