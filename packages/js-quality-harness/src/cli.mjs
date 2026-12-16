import path from "node:path";
import { fileURLToPath } from "node:url";
import { HarnessError, toolError } from "./result.mjs";
import { runChecks } from "./run-checks.mjs";
import { buildRunReport, readToolMetadata } from "./snapshot/session.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const VALUE_FLAGS = new Set([
  "--repo",
  "--target",
  "--base",
  "--policy",
  "--checks",
  "--scopes",
  "--prepare-dependencies",
  "--format",
]);

function splitCommaList(value, flagName) {
  const parts = value.split(",");
  if (parts.some((item) => !item.trim())) {
    throw new HarnessError("INVALID_ARGUMENT", `${flagName} must be a comma-separated list of non-empty values`);
  }
  return parts;
}

function parseCliArgs(argv) {
  const parsed = new Map();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new HarnessError("INVALID_ARGUMENT", `unexpected positional argument: ${token}`);
    }
    const eqIndex = token.indexOf("=");
    let flag;
    let value;
    if (eqIndex !== -1) {
      flag = token.slice(0, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      flag = token;
      if (!VALUE_FLAGS.has(flag)) {
        throw new HarnessError("INVALID_ARGUMENT", `unknown flag: ${flag}`);
      }
      if (index + 1 >= argv.length) {
        throw new HarnessError("INVALID_ARGUMENT", `missing value for ${flag}`);
      }
      index += 1;
      value = argv[index];
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new HarnessError("INVALID_ARGUMENT", `unknown flag: ${flag}`);
    }
    if (parsed.has(flag)) {
      throw new HarnessError("INVALID_ARGUMENT", `duplicate flag: ${flag}`);
    }
    if (!value) {
      throw new HarnessError("INVALID_ARGUMENT", `empty value for ${flag}`);
    }
    parsed.set(flag, value);
  }

  for (const required of ["--repo", "--target", "--policy", "--checks", "--prepare-dependencies"]) {
    if (!parsed.has(required)) {
      throw new HarnessError("INVALID_ARGUMENT", `missing required flag: ${required}`);
    }
  }

  const format = parsed.get("--format") ?? "json";
  if (format !== "json") {
    throw new HarnessError("INVALID_ARGUMENT", `unsupported format '${format}'; only 'json' is supported`);
  }

  const options = {
    repoRoot: parsed.get("--repo"),
    target: parsed.get("--target"),
    policyPath: parsed.get("--policy"),
    checks: splitCommaList(parsed.get("--checks"), "--checks"),
    scopes: parsed.has("--scopes") ? splitCommaList(parsed.get("--scopes"), "--scopes") : ["all"],
    prepareDependencies: parsed.get("--prepare-dependencies"),
  };
  if (parsed.has("--base")) {
    options.base = parsed.get("--base");
  }
  return options;
}

function collectToolErrorSummary(report) {
  const messages = [];
  for (const diag of report.diagnostics) {
    if (diag.kind === "tool-error") {
      messages.push(`[${diag.code}] ${diag.message}`);
    }
  }
  for (const check of report.checks) {
    for (const diag of check.diagnostics) {
      if (diag.kind === "tool-error") {
        messages.push(`[${check.id}/${diag.code}] ${diag.message}`);
      }
    }
  }
  return messages.join("\n") || "Tool execution failed.";
}

function writeStream(stream, text) {
  return new Promise((resolve) => {
    stream.write(text, resolve);
  });
}

async function main() {
  let report;
  try {
    const options = parseCliArgs(process.argv.slice(2));
    report = await runChecks(options);
  } catch (error) {
    const tool = await readToolMetadata(packageRoot).catch(() => null);
    const code = error instanceof HarnessError && error.code ? error.code : "INVALID_ARGUMENT";
    report = buildRunReport({
      diagnostics: [toolError(code, String(error?.message || error))],
      snapshot: null,
      tool,
      checks: [],
    });
  }

  await writeStream(process.stdout, `${JSON.stringify(report)}\n`);
  if (report.outcome === "tool-error") {
    await writeStream(process.stderr, `${collectToolErrorSummary(report)}\n`);
    process.exitCode = 2;
  } else if (report.outcome === "violation") {
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
}

await main();
