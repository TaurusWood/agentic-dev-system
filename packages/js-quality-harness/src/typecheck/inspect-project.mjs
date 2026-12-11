import path from "node:path";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

async function confined(root, candidate, label, required = false) {
  const absolute = path.resolve(candidate);
  if (!inside(root, absolute)) throw new Error(`${label} escapes the disposable root`);
  let existing = absolute;
  while (true) {
    try {
      const resolvedExisting = await realpath(existing);
      const resolved = path.join(resolvedExisting, path.relative(existing, absolute));
      if (!inside(root, resolved)) throw new Error(`${label} resolves outside the disposable root`);
      if (required && existing !== absolute) throw new Error(`${label} does not exist`);
      return resolved;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) throw new Error(`${label} does not exist`);
      existing = parent;
    }
  }
}

function requestedConfig(root, value) {
  if (typeof value !== "string" || !value.endsWith(".json") || path.isAbsolute(value)) throw new Error("project config must be a relative JSON path");
  return path.resolve(root, value);
}

export function parseScopeArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error("scope argv must not be empty");
  if (argv[0] === "-p" && argv.length === 2 && typeof argv[1] === "string") return { config: argv[1] };
  if (argv[0] === "-b" && (argv.length === 1 || (argv.length === 2 && (typeof argv[1] === "string" || argv[1] === "--force")) || (argv.length === 3 && typeof argv[1] === "string" && argv[2] === "--force"))) return { config: argv[1] === "--force" ? undefined : argv[1] };
  throw new Error("scope only supports -p <relative-json> or -b [relative-json] [--force]");
}

async function loadCompiler(root) {
  const typescript = await confined(root, path.join(root, "node_modules/typescript"), "consumer TypeScript", true);
  const manifest = await import(pathToFileURL(path.join(typescript, "package.json")).href, { with: { type: "json" } });
  if (manifest.default.version !== "5.5.4") throw new Error(`consumer TypeScript must be 5.5.4, received ${manifest.default.version}`);
  return import(pathToFileURL(path.join(typescript, "lib/typescript.js")).href);
}

function messages(ts, diagnostics) { return diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); }

async function inspectPaths(root, options) {
  for (const name of ["outDir", "declarationDir", "tsBuildInfoFile", "outFile", "rootDir", "baseUrl"]) {
    if (typeof options[name] === "string") await confined(root, options[name], `${name} path`);
  }
  for (const typeRoot of options.typeRoots || []) if (typeof typeRoot === "string") await confined(root, typeRoot, "typeRoots path");
  if (options.paths && typeof options.paths === "object") for (const values of Object.values(options.paths)) for (const value of values) {
    if (typeof value !== "string") throw new Error("paths target must be a string");
    await confined(root, path.resolve(options.baseUrl || root, value.replace(/\*.*$/, "") || "."), "paths alias");
  }
}

function configHost(ts, configFiles) {
  return {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    fileExists: ts.sys.fileExists,
    readDirectory: ts.sys.readDirectory,
    readFile(file) {
      if (file.endsWith(".json")) configFiles.add(path.resolve(file));
      return ts.sys.readFile(file);
    },
    onUnRecoverableConfigFileDiagnostic() {},
  };
}

export async function inspectProject(root, argv) {
  const parsedArgv = parseScopeArgv(argv);
  const realRoot = await realpath(root);
  const ts = await loadCompiler(realRoot);
  const entry = await confined(realRoot, requestedConfig(realRoot, parsedArgv.config || "tsconfig.json"), "project config", true);
  const visited = new Set(); const visiting = new Set(); const errors = [];
  const visit = async (config) => {
    if (visiting.has(config)) { errors.push(`configuration cycle: ${config}`); return; }
    if (visited.has(config)) return;
    visiting.add(config);
    const configFiles = new Set([config]);
    const read = ts.readConfigFile(config, ts.sys.readFile);
    if (read.error) errors.push(...messages(ts, [read.error]));
    else {
      const parsed = ts.parseJsonConfigFileContent(read.config, configHost(ts, configFiles), path.dirname(config), undefined, config);
      errors.push(...messages(ts, parsed.errors || []));
      for (const file of configFiles) try { await confined(realRoot, file, "configuration file", true); } catch (error) { errors.push(error.message); }
      try { await inspectPaths(realRoot, parsed.options); } catch (error) { errors.push(error.message); }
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
  return { errors: [...new Set(errors)] };
}
