import path from "node:path";
import { fileURLToPath } from "node:url";
import { HarnessError, toolError } from "./result.mjs";
import {
  approveEscape,
  buildModuleIndex,
  runChecks,
  runDiffPlan,
  runGuardTests,
  runProbe,
  verifyEscapes,
} from "./run-checks.mjs";
import { buildRunReport, readToolMetadata } from "./snapshot/session.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SUBCOMMANDS = new Set(["check", "probe", "approve", "verify", "guard-tests", "index", "diff-plan"]);

const CHECK_VALUE_FLAGS = new Set([
  "--repo",
  "--target",
  "--base",
  "--policy",
  "--checks",
  "--scopes",
  "--format",
]);

const SUBCOMMAND_VALUE_FLAGS = {
  probe: new Set(["--repo", "--target", "--base", "--policy", "--format"]),
  approve: new Set(["--repo", "--target", "--base", "--policy", "--id", "--reason", "--format"]),
  verify: new Set(["--repo", "--target", "--base", "--policy", "--format"]),
  "guard-tests": new Set(["--repo", "--target", "--base", "--policy", "--format"]),
  index: new Set(["--repo", "--target", "--base", "--domain", "--scope", "--output", "--format"]),
  "diff-plan": new Set(["--repo", "--target", "--base", "--plan", "--format"]),
};

const SUBCOMMAND_BOOL_FLAGS = {
  probe: new Set(["--write"]),
  "guard-tests": new Set(["--allow-freeze-break"]),
  index: new Set(["--write", "--check"]),
};

function splitCommaList(value, flagName) {
  const parts = value.split(",");
  if (parts.some((item) => !item.trim())) {
    throw new HarnessError("INVALID_ARGUMENT", `${flagName} must be a comma-separated list of non-empty values`);
  }
  return parts;
}

function parseFlags(argv, valueFlags, boolFlags = new Set()) {
  const values = new Map();
  const bools = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) {
      throw new HarnessError("INVALID_ARGUMENT", `unexpected positional argument: ${token}`);
    }
    if (boolFlags.has(token)) {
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
      if (!valueFlags.has(flag)) {
        throw new HarnessError("INVALID_ARGUMENT", `unknown flag: ${flag}`);
      }
      if (index + 1 >= argv.length) {
        throw new HarnessError("INVALID_ARGUMENT", `missing value for ${flag}`);
      }
      index += 1;
      value = argv[index];
    }
    if (!valueFlags.has(flag)) {
      throw new HarnessError("INVALID_ARGUMENT", `unknown flag: ${flag}`);
    }
    if (values.has(flag)) {
      throw new HarnessError("INVALID_ARGUMENT", `duplicate flag: ${flag}`);
    }
    if (!value) {
      throw new HarnessError("INVALID_ARGUMENT", `empty value for ${flag}`);
    }
    values.set(flag, value);
  }
  const format = values.get("--format") ?? "json";
  if (format !== "json") {
    throw new HarnessError("INVALID_ARGUMENT", `unsupported format '${format}'; only 'json' is supported`);
  }
  return { values, bools };
}

function requireFlags(values, names) {
  for (const name of names) {
    if (!values.has(name)) {
      throw new HarnessError("INVALID_ARGUMENT", `missing required flag: ${name}`);
    }
  }
}

function collectToolErrorSummary(report) {
  const messages = [];
  for (const diag of report.diagnostics ?? []) {
    if (diag.kind === "tool-error") {
      messages.push(`[${diag.code}] ${diag.message}`);
    }
  }
  for (const check of report.checks ?? []) {
    for (const diag of check.diagnostics ?? []) {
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

async function dispatch(argv) {
  let command = "check";
  let rest = argv;
  if (argv.length > 0 && !argv[0].startsWith("-")) {
    command = argv[0];
    if (!SUBCOMMANDS.has(command)) {
      throw new HarnessError("INVALID_ARGUMENT", `unknown subcommand: ${command}`);
    }
    rest = argv.slice(1);
  }

  if (command === "check") {
    const { values } = parseFlags(rest, CHECK_VALUE_FLAGS);
    requireFlags(values, ["--repo", "--target", "--policy", "--checks"]);
    const options = {
      repoRoot: values.get("--repo"),
      target: values.get("--target"),
      policyPath: values.get("--policy"),
      checks: splitCommaList(values.get("--checks"), "--checks"),
      scopes: values.has("--scopes") ? splitCommaList(values.get("--scopes"), "--scopes") : ["all"],
    };
    if (values.has("--base")) options.base = values.get("--base");
    return runChecks(options);
  }

  const { values, bools } = parseFlags(
    rest,
    SUBCOMMAND_VALUE_FLAGS[command],
    SUBCOMMAND_BOOL_FLAGS[command] ?? new Set()
  );

  if (command === "probe") {
    requireFlags(values, ["--repo", "--policy"]);
    return runProbe({
      repoRoot: values.get("--repo"),
      target: values.get("--target") ?? "worktree",
      base: values.get("--base") ?? null,
      policyPath: values.get("--policy"),
      writeSuspects: bools.has("--write"),
    });
  }

  if (command === "approve") {
    requireFlags(values, ["--repo", "--policy", "--id", "--reason"]);
    return approveEscape({
      repoRoot: values.get("--repo"),
      target: values.get("--target") ?? "worktree",
      base: values.get("--base") ?? null,
      policyPath: values.get("--policy"),
      targetId: values.get("--id"),
      reason: values.get("--reason"),
    });
  }

  if (command === "verify") {
    requireFlags(values, ["--repo", "--policy"]);
    return verifyEscapes({
      repoRoot: values.get("--repo"),
      target: values.get("--target") ?? "worktree",
      base: values.get("--base") ?? null,
      policyPath: values.get("--policy"),
    });
  }

  if (command === "guard-tests") {
    requireFlags(values, ["--repo", "--policy"]);
    return runGuardTests({
      repoRoot: values.get("--repo"),
      target: values.get("--target") ?? "worktree",
      base: values.get("--base") ?? null,
      policyPath: values.get("--policy"),
      allowFreezeBreak: bools.has("--allow-freeze-break"),
    });
  }

  if (command === "index") {
    requireFlags(values, ["--repo"]);
    return buildModuleIndex({
      repoRoot: values.get("--repo"),
      target: values.get("--target") ?? "worktree",
      base: values.get("--base") ?? null,
      domain: values.get("--domain") ?? "module",
      scope: values.get("--scope") ?? "src",
      output: values.get("--output") ?? null,
      write: bools.has("--write"),
      check: bools.has("--check"),
    });
  }

  requireFlags(values, ["--repo", "--plan"]);
  return runDiffPlan({
    repoRoot: values.get("--repo"),
    target: values.get("--target") ?? "worktree",
    base: values.get("--base") ?? null,
    planPath: values.get("--plan"),
  });
}

async function main() {
  let report;
  try {
    report = await dispatch(process.argv.slice(2));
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
