import { buildReport, exitCodeForOutcome, formatReportText, HarnessError, toolError } from "./report.mjs";
import { runHarness } from "./run-harness.mjs";

const VALUE_FLAGS = new Set(["--repo", "--policy", "--checks", "--scopes", "--files", "--base", "--format"]);
const BOOL_FLAGS = new Set(["--changed"]);

function splitCommaList(value, flagName) {
  const parts = value.split(",");
  if (parts.some((item) => !item.trim())) {
    throw new HarnessError("INVALID_ARGUMENT", `${flagName} must be a comma-separated list of non-empty values`);
  }
  return parts;
}

function parseArgs(argv) {
  const rest = argv[0] === "check" ? argv.slice(1) : argv;
  const values = new Map();
  const bools = new Set();

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === "--update-baseline") {
      throw new HarnessError("INVALID_ARGUMENT", "--update-baseline is not supported");
    }
    if (!token.startsWith("--")) {
      throw new HarnessError("INVALID_ARGUMENT", `unexpected positional argument: ${token}`);
    }
    if (BOOL_FLAGS.has(token)) {
      if (bools.has(token)) throw new HarnessError("INVALID_ARGUMENT", `duplicate flag: ${token}`);
      bools.add(token);
      continue;
    }
    const eqIndex = token.indexOf("=");
    let flag;
    let value;
    if (eqIndex !== -1) {
      flag = token.slice(0, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      flag = token;
      if (!VALUE_FLAGS.has(flag)) throw new HarnessError("INVALID_ARGUMENT", `unknown flag: ${flag}`);
      if (index + 1 >= rest.length) throw new HarnessError("INVALID_ARGUMENT", `missing value for ${flag}`);
      index += 1;
      value = rest[index];
    }
    if (!VALUE_FLAGS.has(flag)) throw new HarnessError("INVALID_ARGUMENT", `unknown flag: ${flag}`);
    if (values.has(flag)) throw new HarnessError("INVALID_ARGUMENT", `duplicate flag: ${flag}`);
    if (!value) throw new HarnessError("INVALID_ARGUMENT", `empty value for ${flag}`);
    values.set(flag, value);
  }

  const format = values.get("--format") ?? "json";
  if (format !== "json" && format !== "text") {
    throw new HarnessError("INVALID_ARGUMENT", `unsupported format '${format}'; expected 'json' or 'text'`);
  }

  return {
    format,
    options: {
      repoRoot: values.get("--repo") ?? process.cwd(),
      policyPath: values.get("--policy") ?? null,
      checks: values.has("--checks") ? splitCommaList(values.get("--checks"), "--checks") : null,
      scopes: values.has("--scopes") ? splitCommaList(values.get("--scopes"), "--scopes") : ["all"],
      targets: values.has("--files") ? splitCommaList(values.get("--files"), "--files") : null,
      changed: bools.has("--changed"),
      base: values.get("--base") ?? null,
    },
  };
}

function writeStream(stream, text) {
  return new Promise((resolve) => {
    stream.write(text, resolve);
  });
}

async function main() {
  let format = "json";
  let report;

  try {
    const parsed = parseArgs(process.argv.slice(2));
    format = parsed.format;
    report = await runHarness(parsed.options);
  } catch (error) {
    const code = error instanceof HarnessError ? error.code : "INVALID_ARGUMENT";
    const hint = error instanceof HarnessError ? error.hint : null;
    report = buildReport({
      repoRoot: null,
      diagnostics: [toolError(code, String(error?.message || error), { hint })],
      checks: [],
    });
  }

  if (format === "text") {
    await writeStream(process.stdout, `${formatReportText(report)}\n`);
  } else {
    await writeStream(process.stdout, `${JSON.stringify(report)}\n`);
    if (report.outcome === "tool-error") {
      await writeStream(process.stderr, `${formatReportText(report)}\n`);
    }
  }

  process.exitCode = exitCodeForOutcome(report.outcome);
}

await main();
