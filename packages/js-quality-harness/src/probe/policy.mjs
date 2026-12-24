import path from "node:path";
import { HarnessError } from "../result.mjs";

const ALLOWED_TOP_KEYS = new Set(["files", "ignores", "ledgerPath", "suspectsPath", "thresholds"]);
const ALLOWED_THRESHOLD_KEYS = new Set([
  "useState",
  "props",
  "hookReturnSize",
  "fileLinesWarn",
  "fileLinesReview",
]);

export const DEFAULT_PROBE_THRESHOLDS = Object.freeze({
  useState: 3,
  props: 8,
  hookReturnSize: 5,
  fileLinesWarn: 200,
  fileLinesReview: 300,
});

export const DEFAULT_LEDGER_PATH = ".harness/escape-approvals.json";
export const DEFAULT_SUSPECTS_PATH = ".harness/suspects.json";

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateRelativePath(value, label) {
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
  return normalised;
}

function validateGlobArray(value, label, { allowEmpty }) {
  if (!Array.isArray(value)) {
    throw new HarnessError("INVALID_POLICY", `${label} must be an array`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a non-empty array`);
  }
  for (const item of value) validateRelativePath(item, label);
}

export function validateProbePolicy(probe, { required = true } = {}) {
  if (probe === undefined || probe === null) {
    if (required) {
      throw new HarnessError("INVALID_POLICY", "policy.probe must be an object when running probe/approve/verify");
    }
    return null;
  }
  if (!isPlainObject(probe)) {
    throw new HarnessError("INVALID_POLICY", "policy.probe must be an object or null");
  }
  for (const key of Object.keys(probe)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `probe policy contains unknown field: ${key}`);
    }
  }
  if (!Object.hasOwn(probe, "files")) {
    throw new HarnessError("INVALID_POLICY", "probe policy missing required field: files");
  }
  validateGlobArray(probe.files, "probe.files", { allowEmpty: false });
  const ignores = probe.ignores === undefined ? [] : probe.ignores;
  validateGlobArray(ignores, "probe.ignores", { allowEmpty: true });

  const ledgerPath = probe.ledgerPath === undefined
    ? DEFAULT_LEDGER_PATH
    : validateRelativePath(probe.ledgerPath, "probe.ledgerPath");
  const suspectsPath = probe.suspectsPath === undefined
    ? DEFAULT_SUSPECTS_PATH
    : validateRelativePath(probe.suspectsPath, "probe.suspectsPath");

  const rawThresholds = probe.thresholds === undefined ? {} : probe.thresholds;
  if (!isPlainObject(rawThresholds)) {
    throw new HarnessError("INVALID_POLICY", "probe.thresholds must be an object");
  }
  for (const key of Object.keys(rawThresholds)) {
    if (!ALLOWED_THRESHOLD_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `probe.thresholds contains unknown field: ${key}`);
    }
  }
  const thresholds = { ...DEFAULT_PROBE_THRESHOLDS };
  for (const key of Object.keys(rawThresholds)) {
    const val = rawThresholds[key];
    if (!Number.isSafeInteger(val) || val < 1) {
      throw new HarnessError("INVALID_POLICY", `probe.thresholds.${key} must be a positive integer`);
    }
    thresholds[key] = val;
  }

  return {
    files: [...probe.files],
    ignores: [...ignores],
    ledgerPath,
    suspectsPath,
    thresholds,
  };
}
