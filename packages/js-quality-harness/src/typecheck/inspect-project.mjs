import path from "node:path";
import { access, readFile } from "node:fs/promises";

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

function configPath(root, value) {
  if (typeof value !== "string" || !value.endsWith(".json") || path.isAbsolute(value)) throw new Error("project config must be a relative JSON path");
  const absolute = path.resolve(root, value);
  if (!inside(root, absolute)) throw new Error("project config escapes the disposable root");
  return absolute;
}

export function parseScopeArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error("scope argv must not be empty");
  if (argv[0] === "-p" && argv.length === 2) return { mode: "project", config: argv[1] };
  if (argv[0] === "-b" && (argv.length === 1 || argv.length === 2 || (argv.length === 3 && argv[2] === "--force"))) {
    return { mode: "build", config: argv[1] === "--force" ? undefined : argv[1] };
  }
  throw new Error("scope only supports -p <relative-json> or -b [relative-json] [--force]");
}

async function compiler(root) {
  try {
    return await import(pathToFileURL(path.join(root, "node_modules/typescript/lib/typescript.js")).href);
  } catch (error) {
    throw new Error(`cannot load consumer TypeScript: ${error.message}`);
  }
}

import { pathToFileURL } from "node:url";

function diagnostics(ts, errors) {
  return errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n"));
}

function outputPaths(root, configFile, options) {
  const configRoot = path.dirname(configFile);
  for (const value of [options.outDir, options.declarationDir, options.tsBuildInfoFile]) {
    if (typeof value === "string" && !inside(root, path.resolve(configRoot, value))) {
      throw new Error(`compiler output escapes disposable root: ${value}`);
    }
  }
}

export async function inspectProject(root, argv) {
  const parsedArgv = parseScopeArgv(argv);
  const ts = await compiler(root);
  const config = configPath(root, parsedArgv.config || "tsconfig.json");
  try { await access(config); } catch { throw new Error(`project config does not exist: ${parsedArgv.config || "tsconfig.json"}`); }
  const read = ts.readConfigFile(config, ts.sys.readFile);
  if (read.error) return { errors: diagnostics(ts, [read.error]) };
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(config), undefined, config);
  const errors = diagnostics(ts, parsed.errors || []);
  if (errors.length) return { errors };
  try { outputPaths(root, config, parsed.options); } catch (error) { return { errors: [error.message] }; }
  if (Array.isArray(read.config.references)) {
    for (const reference of read.config.references) {
      if (typeof reference?.path !== "string") return { errors: ["invalid project reference"] };
      const referencePath = path.resolve(path.dirname(config), reference.path);
      try { await access(referencePath); } catch { return { errors: [`project reference does not exist: ${reference.path}`] }; }
    }
  }
  return { errors: [] };
}
