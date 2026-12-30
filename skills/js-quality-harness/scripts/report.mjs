export class HarnessError extends Error {
  constructor(code, message, hint = null) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
    this.hint = hint;
  }
}

export function serialiseError(error) {
  if (!error) return null;
  return {
    name: String(error.name || "Error"),
    message: String(error.message || error),
    code: typeof error.code === "string" ? error.code : null,
  };
}

export function diagnostic({
  kind,
  severity = kind === "violation" ? "error" : "error",
  code,
  rule = null,
  message,
  path = null,
  range = null,
  scope = null,
  hint = null,
}) {
  return { kind, severity, code, rule, message, path, range, scope, hint };
}

export function toolError(code, message, options = {}) {
  return diagnostic({
    kind: "tool-error",
    severity: "error",
    code,
    message,
    path: options.path ?? null,
    scope: options.scope ?? null,
    hint: options.hint ?? null,
  });
}

export function outcomeForDiagnostics(diagnostics) {
  if (diagnostics.some((item) => item.kind === "tool-error")) return "tool-error";
  if (diagnostics.some((item) => item.kind === "violation" && item.severity === "error")) {
    return "violation";
  }
  return "pass";
}

function compareStrings(a, b) {
  const left = a ?? "";
  const right = b ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareDiagnostics(a, b) {
  return (
    compareStrings(a.path, b.path) ||
    (a.range?.start.line ?? 0) - (b.range?.start.line ?? 0) ||
    (a.range?.start.column ?? 0) - (b.range?.start.column ?? 0) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.rule, b.rule) ||
    compareStrings(a.message, b.message)
  );
}

export function buildReport({ repoRoot, diagnostics = [], checks = [] }) {
  const sortedSessionDiagnostics = [...diagnostics].sort(compareDiagnostics);
  const normalisedChecks = checks.map((check) => {
    const checkDiagnostics = [...(check.diagnostics ?? [])].sort(compareDiagnostics);
    return {
      id: check.id,
      outcome: check.outcome ?? outcomeForDiagnostics(checkDiagnostics),
      skipped: Boolean(check.skipped),
      reason: check.reason ?? null,
      filesExamined: check.filesExamined ?? null,
      baselineHits: [...(check.baselineHits ?? [])],
      diagnostics: checkDiagnostics,
      scopes: [...(check.scopes ?? [])],
    };
  });

  const allDiagnostics = [
    ...sortedSessionDiagnostics,
    ...normalisedChecks.flatMap((check) => check.diagnostics),
  ];

  const errorCount = allDiagnostics.filter(
    (item) => item.kind === "violation" && item.severity === "error"
  ).length;
  const warningCount = allDiagnostics.filter(
    (item) => item.kind === "violation" && item.severity === "warning"
  ).length;
  const toolErrorCount = allDiagnostics.filter((item) => item.kind === "tool-error").length;
  const baselineHits = normalisedChecks.reduce((acc, check) => acc + check.baselineHits.length, 0);

  let outcome = "pass";
  if (toolErrorCount > 0 || normalisedChecks.some((check) => check.outcome === "tool-error")) {
    outcome = "tool-error";
  } else if (errorCount > 0 || normalisedChecks.some((check) => check.outcome === "violation")) {
    outcome = "violation";
  }

  return {
    schemaVersion: 1,
    outcome,
    repoRoot,
    summary: {
      checksRun: normalisedChecks.length,
      errors: errorCount,
      warnings: warningCount,
      toolErrors: toolErrorCount,
      baselineHits,
    },
    diagnostics: sortedSessionDiagnostics,
    checks: normalisedChecks,
  };
}

export function exitCodeForOutcome(outcome) {
  if (outcome === "tool-error") return 2;
  if (outcome === "violation") return 1;
  return 0;
}

export function formatReportText(report, maxItems = 30) {
  const lines = [
    `[js-quality-harness] ${report.outcome.toUpperCase()} — errors: ${report.summary.errors}, warnings: ${report.summary.warnings}, tool-errors: ${report.summary.toolErrors}, baseline-hits: ${report.summary.baselineHits}`,
  ];

  const formatItem = (prefix, item) => {
    const loc = item.path
      ? item.range
        ? `${item.path}:${item.range.start.line}:${item.range.start.column}`
        : item.path
      : "";
    const tag = item.rule ? `${item.code}/${item.rule}` : item.code;
    lines.push(`  - [${prefix}] ${tag}${loc ? ` ${loc}` : ""}: ${item.message}`);
    if (item.hint) lines.push(`    hint: ${item.hint}`);
  };

  let shown = 0;
  for (const item of report.diagnostics) {
    if (shown >= maxItems) break;
    formatItem("session", item);
    shown += 1;
  }

  for (const check of report.checks) {
    const detail = check.skipped
      ? `skipped (${check.reason || "no matching files"})`
      : check.filesExamined !== null
        ? `${check.filesExamined} file(s)`
        : `${check.scopes.length} scope(s)`;
    lines.push(`* ${check.id}: ${check.outcome} (${detail})`);
    for (const item of check.diagnostics) {
      if (shown >= maxItems) break;
      formatItem(check.id, item);
      shown += 1;
    }
  }

  const total = report.summary.errors + report.summary.warnings + report.summary.toolErrors;
  if (total > shown) {
    lines.push(`  ... (${total - shown} more diagnostic(s) omitted; use --format json for full output)`);
  }
  return lines.join("\n");
}
