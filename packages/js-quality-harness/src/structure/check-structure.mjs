import { HarnessError, resultOutcome, toolError } from "../result.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";
import { validateStructurePolicy } from "./policy.mjs";
import maxComponentProps from "./rules/max-component-props.mjs";
import maxUseState from "./rules/max-use-state.mjs";
import noInlineSvg from "./rules/no-inline-svg.mjs";
import oneComponentPerFile from "./rules/one-component-per-file.mjs";

const HARNESS_STRUCTURE_PLUGINS = {
  harness: {
    rules: {
      "one-component-per-file": oneComponentPerFile,
      "max-component-props": maxComponentProps,
      "max-use-state": maxUseState,
      "no-inline-svg": noInlineSvg,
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

function compareStructureDiagnostics(a, b) {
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
    id: "structure",
    outcome: resultOutcome(diagnostics),
    diagnostics,
    baselineHits: [],
    scopes: [],
    executions: [],
    filesExamined,
  };
}

function syntaxToolError(relPath, message, range = null) {
  return {
    kind: "tool-error",
    code: "SYNTAX_ERROR",
    rule: null,
    message,
    path: relPath,
    range,
    scope: null,
    metric: null,
  };
}

function structureViolation(relPath, hit) {
  return {
    kind: "violation",
    code: "RULE_VIOLATION",
    rule: hit.rule,
    message: hit.message,
    path: relPath,
    range: hit.range,
    scope: null,
    metric: null,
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
}

function buildRulesForFile(rules, relPath) {
  const active = {};
  if (rules.oneComponentPerFile) {
    active["harness/one-component-per-file"] = "error";
  }
  if (rules.maxFileLines !== null) {
    active["max-lines"] = ["error", { max: rules.maxFileLines, skipBlankLines: true, skipComments: true }];
  }
  if (rules.maxFunctionLines !== null) {
    active["max-lines-per-function"] = [
      "error",
      { max: rules.maxFunctionLines, skipBlankLines: true, skipComments: true },
    ];
  }
  if (rules.complexity !== null) {
    active.complexity = ["error", { max: rules.complexity }];
  }
  if (rules.maxDepth !== null) {
    active["max-depth"] = ["error", { max: rules.maxDepth }];
  }
  if (rules.maxComponentProps !== null) {
    active["harness/max-component-props"] = ["error", { max: rules.maxComponentProps }];
  }
  if (rules.maxUseState !== null) {
    active["harness/max-use-state"] = ["error", { max: rules.maxUseState }];
  }
  if (
    rules.noInlineSvg.enabled &&
    matchesEslintGlobs(relPath, rules.noInlineSvg.files, rules.noInlineSvg.ignores)
  ) {
    active["harness/no-inline-svg"] = "error";
  }
  return active;
}

/**
 * Run configurable structural quality checks over the immutable snapshot context.
 */
export async function checkStructure(ctx, policy) {
  let validated;
  try {
    validateContext(ctx);
    validated = validateStructurePolicy(policy, { required: true });
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "INVALID_ARGUMENT";
    return emptyResult([toolError(code, String(error?.message || error))], null);
  }

  const diagnostics = [];
  let filesExamined = 0;

  for (const fileEntry of ctx.afterFiles) {
    const relPath = fileEntry.path;
    if (!matchesEslintGlobs(relPath, validated.files, validated.ignores)) {
      continue;
    }

    const afterBytes = await ctx.readAfter(relPath);
    if (afterBytes === null) {
      continue;
    }

    filesExamined += 1;

    let afterText;
    try {
      afterText = decodeUtf8Strict(afterBytes, relPath);
    } catch (error) {
      diagnostics.push(syntaxToolError(relPath, error.message, null));
      continue;
    }

    const activeRules = buildRulesForFile(validated.rules, relPath);
    if (Object.keys(activeRules).length === 0) {
      continue;
    }

    const parsed = parseAndLintWithEslint(relPath, afterText, {
      plugins: HARNESS_STRUCTURE_PLUGINS,
      rules: activeRules,
      targetNodeTypes: null,
    });

    if (parsed.syntaxError) {
      diagnostics.push(syntaxToolError(relPath, parsed.syntaxError.message, parsed.syntaxError.range));
      continue;
    }

    for (const hit of parsed.hits) {
      diagnostics.push(structureViolation(relPath, hit));
    }
  }

  diagnostics.sort(compareStructureDiagnostics);
  return emptyResult(diagnostics, filesExamined);
}
