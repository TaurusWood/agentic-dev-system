import { HarnessError, resultOutcome, toolError } from "../result.mjs";
import { hashNormalizedAst } from "../syntax/ast-hash.mjs";
import {
  buildLineIndex,
  buildUnchangedLineMap,
  formatTokenSpan,
  getBoundaryTokens,
  isNodeCandidateByHunks,
  mapTokenToBeforeSpan,
} from "../syntax/diff.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";
import { resolveExpressionPlan } from "./policy.mjs";
import noConditionalObject from "./rules/no-conditional-object.mjs";
import noMixedConditional from "./rules/no-mixed-conditional.mjs";

const EXPRESSION_NODE_TYPES = new Set(["ConditionalExpression", "LogicalExpression"]);
const HARNESS_PLUGINS = {
  harness: {
    rules: {
      "no-mixed-conditional": noMixedConditional,
      "no-conditional-object": noConditionalObject,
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

function compareExpressionDiagnostics(a, b) {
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
    id: "expressions",
    outcome: resultOutcome(diagnostics),
    diagnostics,
    baselineHits: [],
    scopes: [],
    executions: [],
    filesExamined,
  };
}

function syntaxToolError(path, message, range = null) {
  return {
    kind: "tool-error",
    code: "SYNTAX_ERROR",
    rule: null,
    message,
    path,
    range,
    scope: null,
    metric: null,
  };
}

function expressionViolation(path, hit) {
  return {
    kind: "violation",
    code: "RULE_VIOLATION",
    rule: hit.rule,
    message: hit.message,
    path,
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
  if (typeof ctx.readAfter !== "function" || typeof ctx.readBefore !== "function") {
    throw new HarnessError("INVALID_ARGUMENT", "check context must provide readAfter and readBefore");
  }
  if (!Array.isArray(ctx.changes)) {
    throw new HarnessError("INVALID_ARGUMENT", "check context must provide changes");
  }
}

function buildRulesConfig(ruleNames) {
  const rules = {};
  for (const ruleName of ruleNames) {
    rules[ruleName] = "error";
  }
  return rules;
}

function buildBeforeMatchIndex(beforeHits, beforeTokens) {
  const byKey = new Map();
  for (const hit of beforeHits) {
    const boundary = getBoundaryTokens(beforeTokens, hit.node);
    if (!boundary) continue;
    const astHash = hashNormalizedAst(hit.node);
    const key = [
      hit.rule,
      hit.nodeType,
      astHash,
      formatTokenSpan(boundary.firstToken),
      formatTokenSpan(boundary.lastToken),
    ].join("\0");
    let list = byKey.get(key);
    if (!list) {
      list = [];
      byKey.set(key, list);
    }
    list.push(hit);
  }
  return byKey;
}

function filterChangedCandidates({
  candidates,
  afterText,
  afterTokens,
  beforeText,
  beforeParsed,
  hunks,
}) {
  if (candidates.length === 0) return [];
  if (!beforeParsed || beforeParsed.syntaxError || !beforeParsed.ast) {
    return candidates;
  }

  const beforeLineIndex = buildLineIndex(beforeText);
  const afterLineIndex = buildLineIndex(afterText);
  const afterToBefore = buildUnchangedLineMap(hunks, beforeLineIndex, afterLineIndex);
  const beforeIndex = buildBeforeMatchIndex(beforeParsed.hits, beforeParsed.ast.tokens ?? []);
  const consumedBefore = new Set();
  const kept = [];

  for (const hit of candidates) {
    const boundary = getBoundaryTokens(afterTokens, hit.node);
    if (!boundary) {
      kept.push(hit);
      continue;
    }
    const mappedFirst = mapTokenToBeforeSpan(boundary.firstToken, afterToBefore);
    const mappedLast = mapTokenToBeforeSpan(boundary.lastToken, afterToBefore);
    if (!mappedFirst || !mappedLast) {
      kept.push(hit);
      continue;
    }

    const astHash = hashNormalizedAst(hit.node);
    const key = [hit.rule, hit.nodeType, astHash, mappedFirst, mappedLast].join("\0");
    const matches = beforeIndex.get(key);
    if (matches && matches.length === 1 && !consumedBefore.has(matches[0])) {
      consumedBefore.add(matches[0]);
      continue;
    }
    kept.push(hit);
  }

  return kept;
}

/**
 * Run the three fixed expression rules across the immutable snapshot context.
 */
export async function checkExpressions(ctx, policy) {
  let fileRuleModes;
  try {
    validateContext(ctx);
    fileRuleModes = resolveExpressionPlan(policy, {
      required: true,
      afterFiles: ctx.afterFiles,
    });
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "INVALID_ARGUMENT";
    return emptyResult([toolError(code, String(error?.message || error))], null);
  }

  const changesByAfterPath = new Map();
  for (const change of ctx.changes) {
    if (change && change.newPath && (change.kind === "add" || change.kind === "modify" || change.kind === "rename")) {
      changesByAfterPath.set(change.newPath, change);
    }
  }

  const diagnostics = [];
  let filesExamined = 0;

  for (const [relPath, ruleModes] of fileRuleModes.entries()) {
    const fullRules = [];
    const changedRules = [];
    for (const [rule, mode] of ruleModes.entries()) {
      if (mode === "full-file") fullRules.push(rule);
      else changedRules.push(rule);
    }

    const change = changesByAfterPath.get(relPath) ?? null;
    if (fullRules.length === 0 && !change) {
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

    const activeRules = [...fullRules, ...(change ? changedRules : [])];
    const parsedAfter = parseAndLintWithEslint(relPath, afterText, {
      plugins: HARNESS_PLUGINS,
      rules: buildRulesConfig(activeRules),
      targetNodeTypes: EXPRESSION_NODE_TYPES,
    });

    if (parsedAfter.syntaxError) {
      diagnostics.push(
        syntaxToolError(relPath, parsedAfter.syntaxError.message, parsedAfter.syntaxError.range)
      );
      continue;
    }

    const fullRuleSet = new Set(fullRules);
    const changedHits = [];

    for (const hit of parsedAfter.hits) {
      if (fullRuleSet.has(hit.rule)) {
        diagnostics.push(expressionViolation(relPath, hit));
      } else {
        changedHits.push(hit);
      }
    }

    if (!change || changedHits.length === 0) {
      continue;
    }

    if (change.kind === "add") {
      for (const hit of changedHits) {
        diagnostics.push(expressionViolation(relPath, hit));
      }
      continue;
    }

    const afterLineIndex = buildLineIndex(afterText);
    const candidates = changedHits.filter((hit) =>
      isNodeCandidateByHunks(hit.node, change.hunks, afterLineIndex)
    );
    if (candidates.length === 0) {
      continue;
    }

    let keptHits = candidates;
    const beforePath = change.oldPath;
    if (beforePath) {
      const beforeBytes = await ctx.readBefore(beforePath);
      if (beforeBytes !== null) {
        let beforeText = null;
        let beforeParsed = null;
        try {
          beforeText = decodeUtf8Strict(beforeBytes, beforePath);
          beforeParsed = parseAndLintWithEslint(beforePath, beforeText, {
            plugins: HARNESS_PLUGINS,
            rules: buildRulesConfig(changedRules),
            targetNodeTypes: EXPRESSION_NODE_TYPES,
          });
        } catch {
          beforeParsed = null;
        }
        keptHits = filterChangedCandidates({
          candidates,
          afterText,
          afterTokens: parsedAfter.ast.tokens ?? [],
          beforeText,
          beforeParsed,
          hunks: change.hunks,
        });
      }
    }

    for (const hit of keptHits) {
      diagnostics.push(expressionViolation(relPath, hit));
    }
  }

  diagnostics.sort(compareExpressionDiagnostics);
  return emptyResult(diagnostics, filesExamined);
}
