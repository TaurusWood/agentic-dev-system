import path from "node:path";
import { HarnessError } from "../result.mjs";

const ALLOWED_TOP_KEYS = new Set(["ruleTestFiles", "configFiles", "sutFiles", "supportFiles", "ignores"]);

export const DEFAULT_RULE_TEST_FILES = Object.freeze(["**/*.rule.test.{ts,tsx,js,jsx,mjs,cjs}"]);
export const DEFAULT_CONFIG_FILES = Object.freeze([
  "vitest.config.{ts,mts,cts,js,mjs,cjs}",
  "vite.config.{ts,mts,cts,js,mjs,cjs}",
  "tsconfig*.json",
  "package.json",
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
  for (const item of value) validateGlobPath(item, label);
}

export function validateGuardTestsPolicy(guardTests, { required = true } = {}) {
  if (guardTests === undefined || guardTests === null) {
    if (required) {
      throw new HarnessError("INVALID_POLICY", "policy.guardTests must be an object when running guard-tests");
    }
    return null;
  }
  if (!isPlainObject(guardTests)) {
    throw new HarnessError("INVALID_POLICY", "policy.guardTests must be an object or null");
  }
  for (const key of Object.keys(guardTests)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `guardTests policy contains unknown field: ${key}`);
    }
  }
  if (!Object.hasOwn(guardTests, "sutFiles")) {
    throw new HarnessError("INVALID_POLICY", "guardTests policy missing required field: sutFiles");
  }

  const ruleTestFiles = guardTests.ruleTestFiles === undefined ? [...DEFAULT_RULE_TEST_FILES] : guardTests.ruleTestFiles;
  const configFiles = guardTests.configFiles === undefined ? [...DEFAULT_CONFIG_FILES] : guardTests.configFiles;
  const supportFiles = guardTests.supportFiles === undefined ? [] : guardTests.supportFiles;
  const ignores = guardTests.ignores === undefined ? [] : guardTests.ignores;

  validateGlobArray(ruleTestFiles, "guardTests.ruleTestFiles", { allowEmpty: false });
  validateGlobArray(configFiles, "guardTests.configFiles", { allowEmpty: false });
  validateGlobArray(guardTests.sutFiles, "guardTests.sutFiles", { allowEmpty: false });
  validateGlobArray(supportFiles, "guardTests.supportFiles", { allowEmpty: true });
  validateGlobArray(ignores, "guardTests.ignores", { allowEmpty: true });

  return {
    ruleTestFiles: [...ruleTestFiles],
    configFiles: [...configFiles],
    sutFiles: [...guardTests.sutFiles],
    supportFiles: [...supportFiles],
    ignores: [...ignores],
  };
}
