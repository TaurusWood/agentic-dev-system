import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { diagnostic, HarnessError, outcomeForDiagnostics, toolError } from "../report.mjs";
import { assertConfinedPath, resolveConsumerTool, validateRelativePath } from "../resolve-consumer-tool.mjs";
import { runNodeScript } from "../run-process.mjs";

const ESLINT_CONFIG_CANDIDATES = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yml",
  ".eslintrc.yaml",
];

const LINTABLE_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveEslintConfig(realRoot, explicitConfig) {
  if (explicitConfig) {
    const rel = validateRelativePath(explicitConfig, "eslint.config");
    const abs = await assertConfinedPath(realRoot, rel, "eslint config");
    if (!(await fileExists(abs))) {
      throw new HarnessError("CONFIG_ERROR", `eslint config file does not exist: ${rel}`);
    }
    return { rel, abs, explicit: true };
  }
  for (const name of ESLINT_CONFIG_CANDIDATES) {
    const abs = path.join(realRoot, name);
    if (await fileExists(abs)) {
      return { rel: name, abs, explicit: false };
    }
  }
  throw new HarnessError(
    "CONFIG_ERROR",
    "no ESLint configuration file found in repository root",
    `Add an ESLint config (for example eslint.config.mjs) or specify it in policy.eslint.config.`
  );
}

async function toRelativePosix(realRoot, filePath) {
  const resolved = await realpath(filePath).catch(() => filePath);
  const rel = path.relative(realRoot, resolved);
  if (rel.startsWith(`..${path.sep}`) || rel === "..") return filePath;
  return rel.replaceAll("\\", "/");
}

async function mapEslintMessages(realRoot, results) {
  const diagnostics = [];
  for (const entry of results) {
    const relPath = typeof entry.filePath === "string" ? await toRelativePosix(realRoot, entry.filePath) : null;
    for (const msg of entry.messages ?? []) {
      const line = Number.isInteger(msg.line) && msg.line >= 1 ? msg.line : 1;
      const column = Number.isInteger(msg.column) && msg.column >= 1 ? msg.column : 1;
      const endLine = Number.isInteger(msg.endLine) && msg.endLine >= line ? msg.endLine : line;
      const endColumn =
        Number.isInteger(msg.endColumn) && msg.endColumn >= 1 && (endLine > line || msg.endColumn >= column)
          ? msg.endColumn
          : column;

      if (msg.fatal) {
        diagnostics.push(
          toolError("SYNTAX_ERROR", msg.message || "ESLint fatal parsing error", { path: relPath })
        );
        continue;
      }

      const severity = msg.severity === 2 ? "error" : "warning";
      diagnostics.push(
        diagnostic({
          kind: "violation",
          severity,
          code: "ESLINT",
          rule: msg.ruleId ?? null,
          message: String(msg.message || ""),
          path: relPath,
          range: {
            start: { line, column },
            end: { line: endLine, column: endColumn },
          },
        })
      );
    }
  }
  return diagnostics;
}

export function filterLintableFiles(relPaths) {
  return relPaths.filter((relPath) => LINTABLE_EXTENSIONS.has(path.extname(relPath).toLowerCase()));
}

export async function runEslintCheck({ realRoot, config = {}, targets = null, changedFiles = null }) {
  const eslintTool = await resolveConsumerTool({
    realRoot,
    packageName: "eslint",
    fallbackBin: "bin/eslint.js",
  });
  const eslintConfig = await resolveEslintConfig(realRoot, config.config ?? null);

  if (config.maxWarnings !== undefined) {
    if (typeof config.maxWarnings !== "number" || !Number.isInteger(config.maxWarnings) || config.maxWarnings < 0) {
      throw new HarnessError("INVALID_POLICY", "eslint.maxWarnings must be a non-negative integer");
    }
  }

  let effectiveTargets;
  if (changedFiles !== null) {
    effectiveTargets = filterLintableFiles(changedFiles);
    if (effectiveTargets.length === 0) {
      return {
        id: "eslint",
        outcome: "pass",
        skipped: true,
        reason: "no changed lintable JS/TS files",
        filesExamined: 0,
        baselineHits: [],
        diagnostics: [],
        scopes: [],
      };
    }
  } else if (Array.isArray(targets) && targets.length > 0) {
    effectiveTargets = targets;
  } else if (Array.isArray(config.files) && config.files.length > 0) {
    effectiveTargets = config.files;
  } else {
    effectiveTargets = ["."];
  }

  const args = ["--format", "json"];
  if (eslintConfig.explicit) {
    args.push("--config", eslintConfig.abs);
  }
  if (config.maxWarnings !== undefined) {
    args.push("--max-warnings", String(config.maxWarnings));
  }
  args.push(...effectiveTargets);

  const timeoutMs = typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : 300_000;
  const result = await runNodeScript(eslintTool.binPath, args, { cwd: realRoot, timeoutMs });

  if (result.error || result.timedOut || result.overflow || result.signal) {
    const reason = result.timedOut
      ? `eslint timed out after ${timeoutMs}ms`
      : result.overflow
        ? "eslint output exceeded 16 MiB limit"
        : result.signal
          ? `eslint terminated by signal ${result.signal}`
          : `failed to launch eslint: ${result.error.message}`;
    return {
      id: "eslint",
      outcome: "tool-error",
      filesExamined: null,
      diagnostics: [toolError("PROCESS_ERROR", reason)],
      scopes: [],
      baselineHits: [],
    };
  }

  if (result.status !== 0 && result.status !== 1) {
    const detail = (result.stderr || result.stdout || `exit code ${result.status}`).trim();
    return {
      id: "eslint",
      outcome: "tool-error",
      filesExamined: null,
      diagnostics: [toolError("CONFIG_ERROR", `eslint failed (exit ${result.status}): ${detail}`)],
      scopes: [],
      baselineHits: [],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    return {
      id: "eslint",
      outcome: "tool-error",
      filesExamined: null,
      diagnostics: [
        toolError(
          "OUTPUT_ERROR",
          `could not parse eslint JSON output: ${error.message}`,
          result.stderr ? { hint: result.stderr.trim().slice(0, 300) } : {}
        ),
      ],
      scopes: [],
      baselineHits: [],
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      id: "eslint",
      outcome: "tool-error",
      filesExamined: null,
      diagnostics: [toolError("OUTPUT_ERROR", "eslint JSON output was not an array")],
      scopes: [],
      baselineHits: [],
    };
  }

  const diagnostics = await mapEslintMessages(realRoot, parsed);
  const maxWarningsViolated =
    result.status === 1 &&
    !diagnostics.some((item) => item.kind === "tool-error") &&
    !diagnostics.some((item) => item.kind === "violation" && item.severity === "error");

  if (maxWarningsViolated) {
    const warnings = diagnostics.filter((item) => item.severity === "warning").length;
    diagnostics.push(
      diagnostic({
        kind: "violation",
        severity: "error",
        code: "ESLINT_MAX_WARNINGS",
        message: `eslint reported ${warnings} warning(s), exceeding maxWarnings (${config.maxWarnings})`,
      })
    );
  }

  return {
    id: "eslint",
    outcome: outcomeForDiagnostics(diagnostics),
    filesExamined: parsed.length,
    diagnostics,
    baselineHits: [],
    scopes: [
      {
        name: "default",
        version: eslintTool.version,
        config: eslintConfig.rel,
        outcome: outcomeForDiagnostics(diagnostics),
      },
    ],
  };
}
