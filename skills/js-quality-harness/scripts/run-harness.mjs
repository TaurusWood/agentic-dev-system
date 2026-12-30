import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { runEslintCheck } from "./checks/eslint.mjs";
import { runTypecheck } from "./checks/typecheck.mjs";
import { buildReport, HarnessError, toolError } from "./report.mjs";
import { assertConfinedPath, validateRelativePath } from "./resolve-consumer-tool.mjs";
import { runCommand } from "./run-process.mjs";

const ALLOWED_CHECKS = new Set(["eslint", "typecheck"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

async function readOptionalPolicy(realRoot, policyPath) {
  if (!policyPath) return {};
  const rel = validateRelativePath(policyPath, "policy");
  const abs = await assertConfinedPath(realRoot, rel, "policy file");
  let parsed;
  try {
    parsed = JSON.parse(await readFile(abs, "utf8"));
  } catch (error) {
    throw new HarnessError("INVALID_POLICY", `cannot read policy '${rel}': ${error.message}`);
  }
  if (!isPlainObject(parsed) || parsed.version !== 1) {
    throw new HarnessError("INVALID_POLICY", "policy file must be a JSON object with version: 1");
  }
  return parsed;
}

function splitNullList(stdout) {
  return stdout
    .split("\0")
    .map((item) => item.replaceAll("\\", "/"))
    .filter(Boolean);
}

async function collectChangedFiles(realRoot, baseRef) {
  const diffArgs = ["diff", "--name-only", "-z", "--diff-filter=ACMRT", baseRef ?? "HEAD"];
  const diffRes = await runCommand("git", diffArgs, { cwd: realRoot, timeoutMs: 30_000 });
  if (diffRes.error || diffRes.timedOut || diffRes.signal || diffRes.status !== 0) {
    const detail = (diffRes.stderr || diffRes.error?.message || `exit ${diffRes.status}`).trim();
    throw new HarnessError("PROCESS_ERROR", `failed to collect changed files via git diff: ${detail}`);
  }
  const changed = new Set(splitNullList(diffRes.stdout));

  const untrackedRes = await runCommand("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: realRoot,
    timeoutMs: 30_000,
  });
  if (untrackedRes.error || untrackedRes.timedOut || untrackedRes.signal || untrackedRes.status !== 0) {
    const detail = (untrackedRes.stderr || untrackedRes.error?.message || `exit ${untrackedRes.status}`).trim();
    throw new HarnessError("PROCESS_ERROR", `failed to collect untracked files via git ls-files: ${detail}`);
  }
  for (const file of splitNullList(untrackedRes.stdout)) {
    changed.add(file);
  }

  return [...changed].sort();
}

function normaliseChecks(checks) {
  const selected = checks && checks.length > 0 ? checks : ["eslint", "typecheck"];
  for (const check of selected) {
    if (!ALLOWED_CHECKS.has(check)) {
      throw new HarnessError(
        "INVALID_ARGUMENT",
        `unknown check '${check}'; supported checks are: eslint, typecheck`
      );
    }
  }
  if (new Set(selected).size !== selected.length) {
    throw new HarnessError("INVALID_ARGUMENT", "checks must not contain duplicates");
  }
  return selected;
}

export async function runHarness({
  repoRoot,
  policyPath = null,
  checks = null,
  scopes = ["all"],
  targets = null,
  changed = false,
  base = null,
}) {
  let realRoot;
  try {
    if (typeof repoRoot !== "string" || !repoRoot.trim()) {
      throw new HarnessError("INVALID_ARGUMENT", "repoRoot must be a non-empty path");
    }
    realRoot = await realpath(path.resolve(repoRoot));
  } catch (error) {
    const code = error instanceof HarnessError ? error.code : "INVALID_ARGUMENT";
    return buildReport({
      repoRoot: repoRoot ?? null,
      diagnostics: [toolError(code, String(error?.message || error))],
      checks: [],
    });
  }

  const sessionDiagnostics = [];
  const checkResults = [];

  try {
    const selectedChecks = normaliseChecks(checks);
    const policy = await readOptionalPolicy(realRoot, policyPath);
    const changedFiles = changed && selectedChecks.includes("eslint")
      ? await collectChangedFiles(realRoot, base)
      : null;

    for (const checkId of selectedChecks) {
      try {
        if (checkId === "eslint") {
          if (policy.eslint === null) {
            checkResults.push({
              id: "eslint",
              outcome: "pass",
              skipped: true,
              reason: "disabled in policy (eslint: null)",
              filesExamined: 0,
              diagnostics: [],
              baselineHits: [],
              scopes: [],
            });
            continue;
          }
          checkResults.push(
            await runEslintCheck({
              realRoot,
              config: policy.eslint ?? {},
              targets,
              changedFiles,
            })
          );
        } else if (checkId === "typecheck") {
          if (policy.typecheck === null) {
            checkResults.push({
              id: "typecheck",
              outcome: "pass",
              skipped: true,
              reason: "disabled in policy (typecheck: null)",
              filesExamined: null,
              diagnostics: [],
              baselineHits: [],
              scopes: [],
            });
            continue;
          }
          checkResults.push(
            await runTypecheck({
              realRoot,
              config: policy.typecheck ?? {},
              selectedScopes: scopes,
            })
          );
        }
      } catch (error) {
        const code = error instanceof HarnessError ? error.code : "UNEXPECTED_ERROR";
        const hint = error instanceof HarnessError ? error.hint : null;
        checkResults.push({
          id: checkId,
          outcome: "tool-error",
          filesExamined: null,
          diagnostics: [toolError(code, String(error?.message || error), { hint })],
          baselineHits: [],
          scopes: [],
        });
      }
    }
  } catch (error) {
    const code = error instanceof HarnessError ? error.code : "UNEXPECTED_ERROR";
    const hint = error instanceof HarnessError ? error.hint : null;
    sessionDiagnostics.push(toolError(code, String(error?.message || error), { hint }));
  }

  return buildReport({ repoRoot: realRoot, diagnostics: sessionDiagnostics, checks: checkResults });
}
