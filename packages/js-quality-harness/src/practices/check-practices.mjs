import path from "node:path";
import { HarnessError, resultOutcome, toolError } from "../result.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";
import { validatePracticesPolicy } from "./policy.mjs";
import banTsComment from "./rules/ban-ts-comment.mjs";
import cognitiveComplexity from "./rules/cognitive-complexity.mjs";
import conditionInputs from "./rules/condition-inputs.mjs";
import maxCommentLines from "./rules/max-comment-lines.mjs";
import noArrayIndexKey from "./rules/no-array-index-key.mjs";
import noNestedComponent from "./rules/no-nested-component.mjs";
import noRenderRefAccess from "./rules/no-render-ref-access.mjs";
import noSilentCatch from "./rules/no-silent-catch.mjs";
import noSkippedTests from "./rules/no-skipped-tests.mjs";
import noTimerAbuse from "./rules/no-timer-abuse.mjs";

const GENERIC_UTIL_BASENAME_RE = /^(utils|helpers|common)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/i;

const HARNESS_PRACTICES_PLUGINS = {
  harness: {
    rules: {
      "no-silent-catch": noSilentCatch,
      "condition-inputs": conditionInputs,
      "cognitive-complexity": cognitiveComplexity,
      "max-comment-lines": maxCommentLines,
      "ban-ts-comment": banTsComment,
      "no-nested-component": noNestedComponent,
      "no-array-index-key": noArrayIndexKey,
      "no-render-ref-access": noRenderRefAccess,
      "no-timer-abuse": noTimerAbuse,
      "no-skipped-tests": noSkippedTests,
    },
  },
};

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareStrings(a, b) {
  const left = a ?? "";
  const right = b ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareDiagnostics(a, b) {
  return (
    compareStrings(a.path, b.path) ||
    (a.range?.start.line ?? 0) - (b.range?.start.line ?? 0) ||
    (a.range?.start.column ?? 0) - (b.range?.start.column ?? 0) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.rule, b.rule) ||
    compareStrings(a.message, b.message)
  );
}

function emptyResult(diagnostics = [], filesExamined = null) {
  return {
    id: "practices",
    outcome: resultOutcome(diagnostics),
    diagnostics,
    baselineHits: [],
    scopes: [],
    executions: [],
    filesExamined,
  };
}

function validateContext(ctx) {
  if (!isPlainObject(ctx)) {
    throw new HarnessError("INVALID_ARGUMENT", "check context must be an object");
  }
  if (!Array.isArray(ctx.afterFiles)) {
    throw new HarnessError("INVALID_ARGUMENT", "check context must provide afterFiles");
  }
  if (typeof ctx.readAfter !== "function") {
    throw new HarnessError("INVALID_ARGUMENT", "check context must provide readAfter");
  }
  if (!Array.isArray(ctx.changes)) {
    throw new HarnessError("INVALID_ARGUMENT", "check context must provide changes");
  }
}

function buildRulesForFile(rules, { inMainScope, includeNoSkippedTests }) {
  const active = {};
  if (inMainScope) {
    if (rules.noSilentCatch) active["harness/no-silent-catch"] = "error";
    if (rules.conditionInputs !== null) active["harness/condition-inputs"] = ["error", { max: rules.conditionInputs }];
    if (rules.cognitiveComplexity !== null) active["harness/cognitive-complexity"] = ["error", { max: rules.cognitiveComplexity }];
    if (rules.maxCommentLines !== null) active["harness/max-comment-lines"] = ["error", { max: rules.maxCommentLines }];
    if (rules.banTsComment) active["harness/ban-ts-comment"] = "error";
    if (rules.noNestedComponent) active["harness/no-nested-component"] = "error";
    if (rules.noArrayIndexKey) active["harness/no-array-index-key"] = "error";
    if (rules.noRenderRefAccess) active["harness/no-render-ref-access"] = "error";
    if (rules.noTimerAbuse) active["harness/no-timer-abuse"] = "error";
  }
  if (includeNoSkippedTests) {
    active["harness/no-skipped-tests"] = "error";
  }
  return active;
}

export async function checkPractices(ctx, policy) {
  let validated;
  try {
    validateContext(ctx);
    validated = validatePracticesPolicy(policy, { required: true });
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "INVALID_ARGUMENT";
    return emptyResult([toolError(code, String(error?.message || error))], null);
  }

  const diagnostics = [];

  if (validated.rules.noGenericUtilFiles) {
    for (const change of ctx.changes) {
      if (!change?.newPath) continue;
      if (change.kind !== "add" && change.kind !== "rename") continue;
      if (!matchesEslintGlobs(change.newPath, validated.files, validated.ignores)) continue;
      const base = path.posix.basename(change.newPath);
      if (change.kind === "rename" && change.oldPath && path.posix.basename(change.oldPath) === base) {
        continue;
      }
      if (GENERIC_UTIL_BASENAME_RE.test(base)) {
        diagnostics.push({
          kind: "violation",
          code: "RULE_VIOLATION",
          rule: "harness/no-generic-util-file",
          message: `Creating generic '${base}' catch-all module is disallowed; name the file after its domain responsibility.`,
          path: change.newPath,
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          scope: null,
          metric: null,
        });
      }
    }
  }

  let filesExamined = 0;
  const noSkipped = validated.rules.noSkippedTests;
  const hasDedicatedNoSkippedScope = noSkipped.enabled && noSkipped.hasExplicitFiles;

  for (const fileEntry of ctx.afterFiles) {
    const relPath = fileEntry.path;
    const inMainScope = matchesEslintGlobs(relPath, validated.files, validated.ignores);
    const includeNoSkippedTests =
      noSkipped.enabled &&
      (inMainScope || hasDedicatedNoSkippedScope) &&
      matchesEslintGlobs(relPath, noSkipped.files, noSkipped.ignores);
    if (!inMainScope && !includeNoSkippedTests) continue;

    const bytes = await ctx.readAfter(relPath);
    if (bytes === null) continue;
    filesExamined += 1;

    let text;
    try {
      text = decodeUtf8Strict(bytes, relPath);
    } catch (error) {
      diagnostics.push({
        kind: "tool-error",
        code: "SYNTAX_ERROR",
        rule: null,
        message: error.message,
        path: relPath,
        range: null,
        scope: null,
        metric: null,
      });
      continue;
    }

    const activeRules = buildRulesForFile(validated.rules, { inMainScope, includeNoSkippedTests });
    if (Object.keys(activeRules).length === 0) continue;

    const parsed = parseAndLintWithEslint(relPath, text, {
      plugins: HARNESS_PRACTICES_PLUGINS,
      rules: activeRules,
      targetNodeTypes: null,
    });

    if (parsed.syntaxError) {
      diagnostics.push({
        kind: "tool-error",
        code: "SYNTAX_ERROR",
        rule: null,
        message: parsed.syntaxError.message,
        path: relPath,
        range: parsed.syntaxError.range,
        scope: null,
        metric: null,
      });
      continue;
    }

    for (const hit of parsed.hits) {
      diagnostics.push({
        kind: "violation",
        code: "RULE_VIOLATION",
        rule: hit.rule,
        message: hit.message,
        path: relPath,
        range: hit.range,
        scope: null,
        metric: null,
      });
    }
  }

  diagnostics.sort(compareDiagnostics);
  return emptyResult(diagnostics, filesExamined);
}
