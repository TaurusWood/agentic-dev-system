import path from "node:path";
import { HarnessError } from "../result.mjs";

const ALLOWED_TOP_KEYS = new Set([
  "files",
  "ignores",
  "noCircular",
  "componentDirectoryImports",
  "restrictedImports",
  "restrictedGlobals",
  "noUnusedExports",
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

function validateStringArray(value, label, { allowEmpty }) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new HarnessError("INVALID_POLICY", `${label} must be an array of non-empty strings`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new HarnessError("INVALID_POLICY", `${label} must be a non-empty array`);
  }
}

function normaliseComponentDirImports(value) {
  if (value === undefined || value === false || value === null) {
    return { enabled: false, directories: [], ignores: [] };
  }
  if (value === true) {
    return { enabled: true, directories: [], ignores: [] };
  }
  if (!isPlainObject(value)) {
    throw new HarnessError("INVALID_POLICY", "dependencies.componentDirectoryImports must be boolean, null, or object");
  }
  for (const key of Object.keys(value)) {
    if (!["enabled", "directories", "ignores"].includes(key)) {
      throw new HarnessError("INVALID_POLICY", `dependencies.componentDirectoryImports contains unknown field: ${key}`);
    }
  }
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") {
    throw new HarnessError("INVALID_POLICY", "dependencies.componentDirectoryImports.enabled must be boolean");
  }
  const directories = value.directories === undefined ? [] : value.directories;
  validateGlobArray(directories, "dependencies.componentDirectoryImports.directories", { allowEmpty: true });
  const ignores = value.ignores === undefined ? [] : value.ignores;
  validateGlobArray(ignores, "dependencies.componentDirectoryImports.ignores", { allowEmpty: true });
  return { enabled, directories: [...directories], ignores: [...ignores] };
}

function normaliseNoUnusedExports(value) {
  if (value === undefined || value === false || value === null) {
    return { enabled: false, entryFiles: [], ignores: [] };
  }
  if (value === true) {
    return { enabled: true, entryFiles: [], ignores: [] };
  }
  if (!isPlainObject(value)) {
    throw new HarnessError("INVALID_POLICY", "dependencies.noUnusedExports must be boolean, null, or object");
  }
  for (const key of Object.keys(value)) {
    if (!["enabled", "entryFiles", "ignores"].includes(key)) {
      throw new HarnessError("INVALID_POLICY", `dependencies.noUnusedExports contains unknown field: ${key}`);
    }
  }
  const enabled = value.enabled === undefined ? true : value.enabled;
  if (typeof enabled !== "boolean") {
    throw new HarnessError("INVALID_POLICY", "dependencies.noUnusedExports.enabled must be boolean");
  }
  const entryFiles = value.entryFiles === undefined ? [] : value.entryFiles;
  validateGlobArray(entryFiles, "dependencies.noUnusedExports.entryFiles", { allowEmpty: true });
  const ignores = value.ignores === undefined ? [] : value.ignores;
  validateGlobArray(ignores, "dependencies.noUnusedExports.ignores", { allowEmpty: true });
  return { enabled, entryFiles: [...entryFiles], ignores: [...ignores] };
}

function normaliseRestrictedImports(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new HarnessError("INVALID_POLICY", "dependencies.restrictedImports must be an array");
  }
  return value.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new HarnessError("INVALID_POLICY", `dependencies.restrictedImports[${idx}] must be an object`);
    }
    for (const key of Object.keys(item)) {
      if (!["name", "from", "disallow", "ignores", "message"].includes(key)) {
        throw new HarnessError("INVALID_POLICY", `dependencies.restrictedImports[${idx}] contains unknown field: ${key}`);
      }
    }
    validateGlobArray(item.from, `dependencies.restrictedImports[${idx}].from`, { allowEmpty: false });
    validateStringArray(item.disallow, `dependencies.restrictedImports[${idx}].disallow`, { allowEmpty: false });
    const ignores = item.ignores === undefined ? [] : item.ignores;
    validateGlobArray(ignores, `dependencies.restrictedImports[${idx}].ignores`, { allowEmpty: true });
    if (item.message !== undefined && typeof item.message !== "string") {
      throw new HarnessError("INVALID_POLICY", `dependencies.restrictedImports[${idx}].message must be a string`);
    }
    return {
      name: typeof item.name === "string" ? item.name : null,
      from: [...item.from],
      disallow: [...item.disallow],
      ignores: [...ignores],
      message: item.message ?? null,
    };
  });
}

function normaliseRestrictedGlobals(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new HarnessError("INVALID_POLICY", "dependencies.restrictedGlobals must be an array");
  }
  return value.map((item, idx) => {
    if (!isPlainObject(item)) {
      throw new HarnessError("INVALID_POLICY", `dependencies.restrictedGlobals[${idx}] must be an object`);
    }
    for (const key of Object.keys(item)) {
      if (!["globals", "files", "ignores", "message"].includes(key)) {
        throw new HarnessError("INVALID_POLICY", `dependencies.restrictedGlobals[${idx}] contains unknown field: ${key}`);
      }
    }
    validateStringArray(item.globals, `dependencies.restrictedGlobals[${idx}].globals`, { allowEmpty: false });
    validateGlobArray(item.files, `dependencies.restrictedGlobals[${idx}].files`, { allowEmpty: false });
    const ignores = item.ignores === undefined ? [] : item.ignores;
    validateGlobArray(ignores, `dependencies.restrictedGlobals[${idx}].ignores`, { allowEmpty: true });
    if (item.message !== undefined && typeof item.message !== "string") {
      throw new HarnessError("INVALID_POLICY", `dependencies.restrictedGlobals[${idx}].message must be a string`);
    }
    return {
      globals: [...item.globals],
      files: [...item.files],
      ignores: [...ignores],
      message: item.message ?? null,
    };
  });
}

export function validateDependenciesPolicy(deps, { required = true } = {}) {
  if (deps === undefined || deps === null) {
    if (required) {
      throw new HarnessError("INVALID_POLICY", "policy.dependencies must not be null when dependencies check is selected");
    }
    return null;
  }
  if (!isPlainObject(deps)) {
    throw new HarnessError("INVALID_POLICY", "policy.dependencies must be an object or null");
  }
  for (const key of Object.keys(deps)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new HarnessError("INVALID_POLICY", `dependencies policy contains unknown field: ${key}`);
    }
  }
  if (!Object.hasOwn(deps, "files")) {
    throw new HarnessError("INVALID_POLICY", "dependencies policy missing required field: files");
  }
  validateGlobArray(deps.files, "dependencies.files", { allowEmpty: false });
  const ignores = deps.ignores === undefined ? [] : deps.ignores;
  validateGlobArray(ignores, "dependencies.ignores", { allowEmpty: true });

  const noCircular = deps.noCircular === undefined ? true : deps.noCircular;
  if (typeof noCircular !== "boolean") {
    throw new HarnessError("INVALID_POLICY", "dependencies.noCircular must be a boolean");
  }
  const componentDirectoryImports = normaliseComponentDirImports(deps.componentDirectoryImports);
  const restrictedImports = normaliseRestrictedImports(deps.restrictedImports);
  const restrictedGlobals = normaliseRestrictedGlobals(deps.restrictedGlobals);
  const noUnusedExports = normaliseNoUnusedExports(deps.noUnusedExports);

  const hasEnabled =
    noCircular ||
    componentDirectoryImports.enabled ||
    restrictedImports.length > 0 ||
    restrictedGlobals.length > 0 ||
    noUnusedExports.enabled;
  if (required && !hasEnabled) {
    throw new HarnessError("INVALID_POLICY", "dependencies policy must enable at least one rule");
  }

  return {
    files: [...deps.files],
    ignores: [...ignores],
    noCircular,
    componentDirectoryImports,
    restrictedImports,
    restrictedGlobals,
    noUnusedExports,
  };
}
