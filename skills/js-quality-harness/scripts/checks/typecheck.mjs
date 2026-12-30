import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { diagnostic, HarnessError, outcomeForDiagnostics, toolError } from "../report.mjs";
import { assertConfinedPath, resolveConsumerTool, validateRelativePath } from "../resolve-consumer-tool.mjs";
import { runNodeScript } from "../run-process.mjs";

const LOCATED_DIAG = /^(.*?)\(([1-9]\d*),([1-9]\d*)\): error TS(\d+): (.*)$/;
const GLOBAL_DIAG = /^error TS(\d+): (.*)$/;

function normaliseRelative(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

async function readBaseline(realRoot, baselinePath) {
  if (!baselinePath) return new Set();
  const rel = validateRelativePath(baselinePath, "typecheck.baseline");
  const abs = await assertConfinedPath(realRoot, rel, "typecheck baseline");
  let text;
  try {
    text = await readFile(abs, "utf8");
  } catch (error) {
    throw new HarnessError("BASELINE_ERROR", `cannot read baseline '${rel}': ${error.message}`);
  }
  const entries = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(.*?)\(line ([1-9]\d*)\): TS(\d+)$/.exec(line);
    if (!match) {
      throw new HarnessError("BASELINE_ERROR", `invalid baseline entry in '${rel}': ${line}`);
    }
    const file = validateRelativePath(match[1], "baseline entry path");
    if (/\.json$/i.test(file)) {
      throw new HarnessError("BASELINE_ERROR", `baseline must not contain configuration file: ${file}`);
    }
    entries.add(`${file}(line ${match[2]}): TS${match[3]}`);
  }
  return entries;
}

function parseScopeArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((item) => typeof item !== "string" || !item.trim())) {
    throw new HarnessError("INVALID_POLICY", "typecheck scope argv must be a non-empty string array");
  }
  if (argv.includes("--update-baseline")) {
    throw new HarnessError("INVALID_ARGUMENT", "--update-baseline is not supported");
  }
  if (argv[0] === "-p") {
    if (argv.length === 2) return { config: validateRelativePath(argv[1], "tsconfig path"), argv };
    if (argv.length === 3 && argv[2] === "--noEmit") {
      return { config: validateRelativePath(argv[1], "tsconfig path"), argv };
    }
  } else if (argv[0] === "-b") {
    if (argv.length === 1) return { config: "tsconfig.json", argv };
    if (argv.length === 2) {
      return argv[1] === "--force"
        ? { config: "tsconfig.json", argv }
        : { config: validateRelativePath(argv[1], "tsconfig path"), argv };
    }
    if (argv.length === 3 && argv[2] === "--force") {
      return { config: validateRelativePath(argv[1], "tsconfig path"), argv };
    }
  }
  throw new HarnessError(
    "INVALID_POLICY",
    "typecheck scope only supports '-p <rel.json> [--noEmit]' or '-b [rel.json] [--force]'"
  );
}

async function loadConsumerTsApi(realRoot, tsTool) {
  const tsLibPath = await assertConfinedPath(
    realRoot,
    path.join(tsTool.packageDir, "lib", "typescript.js"),
    "consumer TypeScript lib/typescript.js"
  ).catch((error) => {
    throw new HarnessError("MISSING_DEPENDENCY", error.message);
  });
  let mod;
  try {
    mod = await import(pathToFileURL(tsLibPath).href);
  } catch (error) {
    throw new HarnessError("CONFIG_ERROR", `failed to load consumer TypeScript compiler API: ${error.message}`);
  }
  const ts = mod?.default && typeof mod.default === "object" ? mod.default : mod;
  if (typeof ts?.readConfigFile !== "function" || typeof ts?.sys?.readFile !== "function") {
    throw new HarnessError("CONFIG_ERROR", "consumer TypeScript compiler API is missing readConfigFile or sys.readFile");
  }
  return ts;
}

async function detectDefaultScopes(realRoot) {
  const tsconfigPath = await assertConfinedPath(realRoot, "tsconfig.json", "tsconfig.json").catch(() => null);
  if (!tsconfigPath) {
    throw new HarnessError(
      "CONFIG_ERROR",
      "no tsconfig.json found in repository root",
      "Add tsconfig.json or declare explicit scopes in policy.typecheck.scopes."
    );
  }
  const tsTool = await resolveConsumerTool({
    realRoot,
    startDir: path.dirname(tsconfigPath),
    packageName: "typescript",
    fallbackBin: "bin/tsc",
  });
  const ts = await loadConsumerTsApi(realRoot, tsTool);
  const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (read.error) {
    const msg = typeof ts.flattenDiagnosticMessageText === "function"
      ? ts.flattenDiagnosticMessageText(read.error.messageText, "\n")
      : String(read.error.messageText);
    throw new HarnessError("CONFIG_ERROR", `invalid tsconfig.json: ${msg}`);
  }
  if (Array.isArray(read.config?.references) && read.config.references.length > 0) {
    return { default: ["-b"] };
  }
  return { default: ["-p", "tsconfig.json", "--noEmit"] };
}

function isConfigFilePath(relPath) {
  return /\.json$/i.test(relPath);
}

function parseTscOutput(stdout, realRoot, scopeName, baselineSet) {
  const diagnostics = [];
  const baselineHits = [];
  const unparsed = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    // Continuation lines from multi-line TS error messages start with whitespace.
    if (/^\s+/.test(line)) continue;

    const located = LOCATED_DIAG.exec(line);
    if (located) {
      const absOrRel = located[1];
      const lineNum = Number(located[2]);
      const colNum = Number(located[3]);
      const code = `TS${located[4]}`;
      const message = located[5];
      const relPath = path.isAbsolute(absOrRel)
        ? normaliseRelative(path.relative(realRoot, absOrRel))
        : normaliseRelative(absOrRel);
      if (isConfigFilePath(relPath)) {
        diagnostics.push(
          toolError(code, message, { path: relPath, scope: scopeName })
        );
        continue;
      }
      const baselineKey = `${relPath}(line ${lineNum}): ${code}`;
      if (baselineSet.has(baselineKey)) {
        baselineHits.push(baselineKey);
        continue;
      }
      diagnostics.push(
        diagnostic({
          kind: "violation",
          severity: "error",
          code,
          message,
          path: relPath,
          range: {
            start: { line: lineNum, column: colNum },
            end: { line: lineNum, column: colNum },
          },
          scope: scopeName,
        })
      );
      continue;
    }

    const global = GLOBAL_DIAG.exec(line);
    if (global) {
      diagnostics.push(
        toolError(`TS${global[1]}`, global[2], { scope: scopeName })
      );
      continue;
    }

    unparsed.push(line);
  }

  return { diagnostics, baselineHits, unparsed };
}

export async function runTypecheck({ realRoot, config = {}, selectedScopes = ["all"] }) {
  const baselineSet = await readBaseline(realRoot, config.baseline ?? null);
  const scopesMap = config.scopes && Object.keys(config.scopes).length > 0
    ? config.scopes
    : await detectDefaultScopes(realRoot);

  const scopeNames = selectedScopes.includes("all") ? Object.keys(scopesMap) : selectedScopes;
  for (const name of scopeNames) {
    if (!Object.hasOwn(scopesMap, name)) {
      throw new HarnessError("INVALID_ARGUMENT", `unknown typecheck scope: ${name}`);
    }
  }

  const timeoutMs = typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : 300_000;
  const allDiagnostics = [];
  const allBaselineHits = [];
  const scopeResults = [];

  for (const scopeName of scopeNames) {
    const { config: configRel, argv } = parseScopeArgv(scopesMap[scopeName]);
    const configAbs = await assertConfinedPath(realRoot, configRel, `typecheck config '${configRel}'`);
    const tsTool = await resolveConsumerTool({
      realRoot,
      startDir: path.dirname(configAbs),
      packageName: "typescript",
      fallbackBin: "bin/tsc",
    });

    const args = [...argv, "--pretty", "false", "--locale", "en"];
    const result = await runNodeScript(tsTool.binPath, args, { cwd: realRoot, timeoutMs });

    if (result.error || result.timedOut || result.overflow || result.signal) {
      const reason = result.timedOut
        ? `tsc (${scopeName}) timed out after ${timeoutMs}ms`
        : result.overflow
          ? `tsc (${scopeName}) output exceeded 16 MiB limit`
          : result.signal
            ? `tsc (${scopeName}) terminated by signal ${result.signal}`
            : `failed to launch tsc (${scopeName}): ${result.error.message}`;
      const diag = toolError("PROCESS_ERROR", reason, { scope: scopeName });
      allDiagnostics.push(diag);
      scopeResults.push({ name: scopeName, version: tsTool.version, outcome: "tool-error", baselineHits: [] });
      continue;
    }

    if (result.stderr.trim().length > 0) {
      const diag = toolError("PROCESS_ERROR", `tsc (${scopeName}) emitted stderr: ${result.stderr.trim()}`, {
        scope: scopeName,
      });
      allDiagnostics.push(diag);
      scopeResults.push({ name: scopeName, version: tsTool.version, outcome: "tool-error", baselineHits: [] });
      continue;
    }

    const parsed = parseTscOutput(result.stdout, realRoot, scopeName, baselineSet);
    const scopeDiagnostics = [...parsed.diagnostics];

    if (parsed.unparsed.length > 0) {
      scopeDiagnostics.push(
        toolError("OUTPUT_ERROR", `unrecognized tsc output in scope '${scopeName}': ${parsed.unparsed[0]}`, {
          scope: scopeName,
        })
      );
    } else if (result.status !== 0 && scopeDiagnostics.length === 0 && parsed.baselineHits.length === 0) {
      scopeDiagnostics.push(
        toolError("PROCESS_ERROR", `tsc (${scopeName}) exited with status ${result.status} and no diagnostics`, {
          scope: scopeName,
        })
      );
    }

    const scopeOutcome = outcomeForDiagnostics(scopeDiagnostics);
    allDiagnostics.push(...scopeDiagnostics);
    allBaselineHits.push(...parsed.baselineHits);
    scopeResults.push({
      name: scopeName,
      version: tsTool.version,
      outcome: scopeOutcome,
      baselineHits: parsed.baselineHits,
    });
  }

  return {
    id: "typecheck",
    outcome: outcomeForDiagnostics(allDiagnostics),
    filesExamined: null,
    diagnostics: allDiagnostics,
    baselineHits: allBaselineHits,
    scopes: scopeResults,
  };
}
