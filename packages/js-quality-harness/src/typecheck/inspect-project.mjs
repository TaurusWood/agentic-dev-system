import path from "node:path";
import { lstat, readFile, readlink, realpath, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { HarnessError } from "../result.mjs";

const MAX_SYMLINK_EXPANSIONS = 40;

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

function appendSegment(prefix, segment) {
  return prefix.endsWith(path.sep) ? `${prefix}${segment}` : `${prefix}${path.sep}${segment}`;
}

async function rebaseAbsoluteTarget(realRoot, target, label) {
  const { root: fsRoot } = path.parse(target);
  const segments = target.split(path.sep).filter(Boolean);
  let prefix = fsRoot;
  if (fsRoot === realRoot) return segments;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === ".") continue;
    prefix = appendSegment(prefix, segment);
    let resolvedPrefix;
    try {
      resolvedPrefix = await realpath(prefix);
    } catch (error) {
      if (error.code === "ELOOP") throw new Error(`${label} contains a symlink cycle`);
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        throw new Error(`${label} resolves outside the disposable root`);
      }
      throw error;
    }
    if (resolvedPrefix === realRoot) {
      return segments.slice(index + 1);
    }
  }
  throw new Error(`${label} resolves outside the disposable root`);
}

async function confined(root, candidate, label, required = false) {
  const realRoot = await realpath(root);
  const absolute = path.resolve(realRoot, candidate);
  if (!inside(realRoot, absolute)) throw new Error(`${label} escapes the disposable root`);
  const rel = path.relative(realRoot, absolute);
  if (!rel) return realRoot;

  let current = realRoot;
  const parts = rel.split(path.sep).filter(Boolean);
  const seen = new Set();
  let expansions = 0;

  while (parts.length > 0) {
    const part = parts.shift();
    if (part === ".") continue;
    if (part === "..") {
      current = path.dirname(current);
      if (!inside(realRoot, current)) throw new Error(`${label} resolves outside the disposable root`);
      continue;
    }
    const next = path.join(current, part);
    let stats;
    try {
      stats = await lstat(next);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (required) throw new Error(`${label} does not exist`);
      const tail = path.resolve(next, ...parts);
      if (!inside(realRoot, tail)) throw new Error(`${label} resolves outside the disposable root`);
      return tail;
    }
    if (stats.isSymbolicLink()) {
      const key = `${next}\0${parts.join("/")}`;
      expansions += 1;
      if (seen.has(key) || expansions > MAX_SYMLINK_EXPANSIONS) {
        throw new Error(`${label} contains a symlink cycle`);
      }
      seen.add(key);
      const target = await readlink(next);
      if (path.isAbsolute(target)) {
        const tailParts = await rebaseAbsoluteTarget(realRoot, target, label);
        current = realRoot;
        parts.unshift(...tailParts);
      } else {
        const targetParts = target.split(/[\\/]/).filter(Boolean);
        parts.unshift(...targetParts);
      }
      continue;
    }
    current = next;
  }
  return current;
}

function validateConfigPath(value) {
  if (typeof value !== "string" || !value.trim() || value.startsWith("-")) {
    throw new HarnessError("INVALID_POLICY", "project config must be a relative JSON path");
  }
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new HarnessError("INVALID_POLICY", "project config must be a relative JSON path");
  }
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    !normalised ||
    normalised === "." ||
    path.posix.isAbsolute(normalised) ||
    normalised.split("/").includes("..") ||
    !normalised.endsWith(".json") ||
    path.posix.basename(normalised).length <= ".json".length
  ) {
    throw new HarnessError("INVALID_POLICY", "project config must be a relative JSON path");
  }
  return value;
}

function requestedConfig(root, value) {
  validateConfigPath(value);
  return path.resolve(root, value);
}

export function parseScopeArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((item) => typeof item !== "string" || !item.trim())) {
    throw new HarnessError("INVALID_POLICY", "scope argv must be a non-empty string array");
  }
  if (argv[0] === "-p") {
    if (argv.length === 2) {
      return { config: validateConfigPath(argv[1]) };
    }
    if (argv.length === 3 && argv[2] === "--noEmit") {
      return { config: validateConfigPath(argv[1]) };
    }
  } else if (argv[0] === "-b") {
    if (argv.length === 1) {
      return { config: undefined };
    }
    if (argv.length === 2) {
      if (argv[1] === "--force") return { config: undefined };
      return { config: validateConfigPath(argv[1]) };
    }
    if (argv.length === 3 && argv[2] === "--force") {
      return { config: validateConfigPath(argv[1]) };
    }
  }
  throw new HarnessError("INVALID_POLICY", "scope only supports -p <relative-json> [--noEmit] or -b [relative-json] [--force]");
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

async function assertConfinedRegularFile(realRoot, candidate, label) {
  let resolved;
  try {
    resolved = await confined(realRoot, candidate, label, true);
  } catch (error) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", error.message);
  }
  let stats;
  try {
    stats = await stat(resolved);
  } catch (error) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `${label} is missing: ${error.message}`);
  }
  if (!stats.isFile()) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `${label} must be a file`);
  }
  return resolved;
}

async function resolveCompiler(realRoot, startDir) {
  let dir = inside(realRoot, startDir) ? startDir : realRoot;
  let tsDir = null;

  while (inside(realRoot, dir)) {
    const candidate = path.join(dir, "node_modules", "typescript");
    let exists = false;
    try {
      await lstat(candidate);
      exists = true;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `cannot inspect consumer TypeScript at ${candidate}: ${error.message}`);
      }
    }
    if (exists) {
      try {
        tsDir = await confined(realRoot, candidate, "consumer TypeScript", true);
      } catch (error) {
        throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", error.message);
      }
      break;
    }
    if (dir === realRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (!tsDir) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", "consumer TypeScript (node_modules/typescript) was not found");
  }

  const tsPkgPath = await assertConfinedRegularFile(realRoot, path.join(tsDir, "package.json"), "consumer TypeScript package.json");
  const tsLibPath = await assertConfinedRegularFile(realRoot, path.join(tsDir, "lib", "typescript.js"), "consumer TypeScript lib/typescript.js");
  const tscBin = await assertConfinedRegularFile(realRoot, path.join(tsDir, "bin", "tsc"), "consumer TypeScript bin/tsc");

  let manifest;
  try {
    manifest = JSON.parse(await readFile(tsPkgPath, "utf8"));
  } catch (error) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `invalid consumer TypeScript package.json: ${error.message}`);
  }
  if (!isPlainObject(manifest) || manifest.name !== "typescript" || typeof manifest.version !== "string" || !manifest.version.trim()) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", "consumer TypeScript package.json must declare name 'typescript' and a non-empty version");
  }

  let mod;
  try {
    mod = await import(pathToFileURL(tsLibPath).href);
  } catch (error) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `failed to load consumer TypeScript compiler API: ${error.message}`);
  }
  const ts = mod?.default && typeof mod.default === "object" ? mod.default : mod;
  const requiredFns = [
    "readConfigFile",
    "parseJsonConfigFileContent",
    "createProgram",
    "resolveProjectReferencePath",
    "flattenDiagnosticMessageText",
  ];
  for (const name of requiredFns) {
    if (typeof ts?.[name] !== "function") {
      throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `consumer TypeScript compiler API is missing ${name}`);
    }
  }
  if (
    !ts?.sys ||
    typeof ts.sys !== "object" ||
    typeof ts.sys.readFile !== "function" ||
    typeof ts.sys.fileExists !== "function" ||
    typeof ts.sys.readDirectory !== "function"
  ) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", "consumer TypeScript compiler API is missing required sys methods");
  }

  return { ts, tscBin };
}

function messages(ts, diagnostics) { return diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); }

async function inspectPaths(root, options, configDir) {
  for (const name of ["outDir", "declarationDir", "tsBuildInfoFile", "outFile", "rootDir", "baseUrl", "pathsBasePath"]) {
    if (typeof options[name] === "string") await confined(root, options[name], `${name} path`);
  }
  for (const rootDir of options.rootDirs || []) if (typeof rootDir === "string") await confined(root, rootDir, "rootDirs path");
  for (const typeRoot of options.typeRoots || []) if (typeof typeRoot === "string") await confined(root, typeRoot, "typeRoots path");
  if (options.paths && typeof options.paths === "object") {
    const pathsBase = options.baseUrl || options.pathsBasePath || configDir;
    for (const values of Object.values(options.paths)) {
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (typeof value !== "string") throw new Error("paths target must be a string");
        await confined(root, path.resolve(pathsBase, value.replace(/\*.*$/, "") || "."), "paths alias");
      }
    }
  }
}

function configHost(ts, realRoot, configFiles) {
  return {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists(file) {
      const resolved = path.resolve(realRoot, file);
      if (!inside(realRoot, resolved)) return false;
      return ts.sys.fileExists(file);
    },
    readDirectory: ts.sys.readDirectory,
    readFile(file) {
      const resolved = path.resolve(realRoot, file);
      if (!inside(realRoot, resolved)) {
        configFiles.add(resolved);
        return undefined;
      }
      const content = ts.sys.readFile(file);
      if (content !== undefined) configFiles.add(resolved);
      return content;
    },
    onUnRecoverableConfigFileDiagnostic() {},
  };
}

export async function inspectProject(root, argv) {
  const parsedArgv = parseScopeArgv(argv);
  const realRoot = await realpath(root);
  const entry = await confined(realRoot, requestedConfig(realRoot, parsedArgv.config || "tsconfig.json"), "project config", true);
  const { ts, tscBin } = await resolveCompiler(realRoot, path.dirname(entry));
  const visited = new Set(); const visiting = new Set(); const errors = [];
  const visit = async (config) => {
    if (visiting.has(config)) { errors.push(`configuration cycle: ${config}`); return; }
    if (visited.has(config)) return;
    visiting.add(config);
    const configFiles = new Set([config]);
    const read = ts.readConfigFile(config, ts.sys.readFile);
    if (read.error) errors.push(...messages(ts, [read.error]));
    else {
      const configDir = path.dirname(config);
      const parsed = ts.parseJsonConfigFileContent(read.config, configHost(ts, realRoot, configFiles), configDir, undefined, config);
      errors.push(...messages(ts, parsed.errors || []));
      for (const file of configFiles) try { await confined(realRoot, file, "configuration file", true); } catch (error) { errors.push(error.message); }
      try { await inspectPaths(realRoot, parsed.options, configDir); } catch (error) { errors.push(error.message); }
      for (const source of parsed.fileNames || []) try { await confined(realRoot, source, "source file", true); } catch (error) { errors.push(error.message); }
      const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options, projectReferences: parsed.projectReferences });
      for (const source of program.getSourceFiles()) try { await confined(realRoot, source.fileName, "resolved source file", true); } catch (error) { errors.push(error.message); }
      for (const reference of parsed.projectReferences || []) {
        try { await visit(await confined(realRoot, ts.resolveProjectReferencePath(reference), "project reference", true)); } catch (error) { errors.push(error.message); }
      }
    }
    visiting.delete(config); visited.add(config);
  };
  await visit(entry);
  return { errors: [...new Set(errors)], tscBin };
}
