import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readPolicy } from "../read-policy.mjs";
import { HarnessError, toolError } from "../result.mjs";
import { captureSnapshot } from "../snapshot/capture.mjs";
import { buildRunReport, readToolMetadata } from "../snapshot/session.mjs";
import { collectTopLevelComponents, collectTopLevelHooks } from "../structure/rules/react-component.mjs";
import { hashNormalizedAst } from "../syntax/ast-hash.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";
import { validateProbePolicy } from "./policy.mjs";

const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect"]);
const TIMER_APIS = new Set(["setTimeout", "setInterval", "requestAnimationFrame", "queueMicrotask"]);
const FUNCTION_NODES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

function nodeRange(node) {
  if (!node?.loc) return { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } };
  return {
    start: { line: node.loc.start.line, column: node.loc.start.column + 1 },
    end: { line: node.loc.end.line, column: node.loc.end.column + 1 },
  };
}

function snippetOf(text, range) {
  const lines = text.split(/\r?\n/);
  const startIdx = Math.max(0, (range.start.line ?? 1) - 1);
  const endIdx = Math.min(lines.length, Math.max(startIdx + 1, Math.min(startIdx + 3, range.end.line ?? startIdx + 1)));
  return lines.slice(startIdx, endIdx).join("\n").slice(0, 240);
}

function makeSuspectId(rule, file, symbol, astHash) {
  return createHash("sha256")
    .update(`${rule}\0${file}\0${symbol}\0${astHash}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

function walkSubtree(root, visitorKeys, fn, { stopAtNestedFunctions = false } = {}) {
  if (!root || typeof root !== "object") return;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    fn(node);
    if (stopAtNestedFunctions && node !== root && FUNCTION_NODES.has(node.type)) continue;
    const keys = visitorKeys?.[node.type] ?? Object.keys(node);
    for (const key of keys) {
      if (SKIP_KEYS.has(key)) continue;
      const child = node[key];
      if (!child) continue;
      if (Array.isArray(child)) {
        for (let i = child.length - 1; i >= 0; i -= 1) {
          if (child[i] && typeof child[i].type === "string") stack.push(child[i]);
        }
      } else if (typeof child === "object" && typeof child.type === "string") {
        stack.push(child);
      }
    }
  }
}

function isCallTo(node, names) {
  if (!node || node.type !== "CallExpression") return null;
  const callee = node.callee;
  if (callee?.type === "Identifier" && names.has(callee.name)) return callee.name;
  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.type === "Identifier" &&
    names.has(callee.property.name)
  ) {
    if (callee.object?.type === "Identifier" && (callee.object.name === "React" || callee.object.name === "window" || callee.object.name === "globalThis")) {
      return callee.property.name;
    }
    return callee.property.name;
  }
  return null;
}

function isDomOnlyRef(refName, fnBody, visitorKeys) {
  let usedInJsxRef = false;
  let usedOtherwise = false;
  walkSubtree(fnBody, visitorKeys, (node) => {
    if (node.type === "JSXAttribute" && node.name?.type === "JSXIdentifier" && node.name.name === "ref") {
      if (node.value?.type === "JSXExpressionContainer" && node.value.expression?.type === "Identifier" && node.value.expression.name === refName) {
        usedInJsxRef = true;
      }
      return;
    }
    if (
      node.type === "MemberExpression" &&
      !node.computed &&
      node.object?.type === "Identifier" &&
      node.object.name === refName &&
      node.property?.type === "Identifier" &&
      node.property.name === "current"
    ) {
      // Allow ref.current inside event handlers / effects for DOM method calls or null checks.
      const parent = node.parent;
      if (parent?.type === "AssignmentExpression" && parent.left === node) {
        usedOtherwise = true;
      }
    }
  });
  return usedInJsxRef && !usedOtherwise;
}

function isLazyInitRef(refName, fnBody, visitorKeys) {
  let hasLazy = false;
  let hasOtherWrite = false;
  walkSubtree(fnBody, visitorKeys, (node) => {
    if (
      node.type === "IfStatement" &&
      node.test?.type === "BinaryExpression" &&
      (node.test.operator === "===" || node.test.operator === "==")
    ) {
      const leftRef = node.test.left?.type === "MemberExpression" && node.test.left.object?.name === refName && node.test.left.property?.name === "current";
      const rightNull = node.test.right?.type === "Literal" && node.test.right.value === null;
      if (leftRef && rightNull) {
        hasLazy = true;
      }
    }
    if (
      node.type === "AssignmentExpression" &&
      node.left?.type === "MemberExpression" &&
      node.left.object?.name === refName &&
      node.left.property?.name === "current"
    ) {
      // Simplified check: any assignment count tracked via lazy guard presence
      hasOtherWrite = true;
    }
  }, { stopAtNestedFunctions: true });
  return hasLazy && hasOtherWrite;
}

function countEffectiveLines(text) {
  let count = 0;
  let inBlockComment = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (inBlockComment) {
      if (line.includes("*/")) inBlockComment = false;
      continue;
    }
    if (line.startsWith("//")) continue;
    if (line.startsWith("/*")) {
      if (!line.includes("*/")) inBlockComment = true;
      continue;
    }
    count += 1;
  }
  return count;
}

function countHookReturns(fnNode, visitorKeys) {
  let maxItems = 0;
  walkSubtree(fnNode.body, visitorKeys, (node) => {
    if (node.type === "ReturnStatement" && node.argument) {
      if (node.argument.type === "ObjectExpression") {
        maxItems = Math.max(maxItems, node.argument.properties.length);
      } else if (node.argument.type === "ArrayExpression") {
        maxItems = Math.max(maxItems, node.argument.elements.length);
      }
    }
  }, { stopAtNestedFunctions: true });
  return maxItems;
}

function extractFileSuspects(relPath, text, thresholds) {
  const parsed = parseAndLintWithEslint(relPath, text, { plugins: {}, rules: {}, targetNodeTypes: null });
  if (parsed.syntaxError) {
    throw new HarnessError("SYNTAX_ERROR", `${relPath}: ${parsed.syntaxError.message}`);
  }
  const ast = parsed.ast;
  const visitorKeys = parsed.visitorKeys;
  const suspects = [];

  const components = collectTopLevelComponents(ast, visitorKeys);
  const hooks = collectTopLevelHooks(ast);
  const scopeEntries = [];
  const seenFns = new Set();
  for (const c of components) {
    if (c.fnNode && !seenFns.has(c.fnNode)) {
      seenFns.add(c.fnNode);
      scopeEntries.push({ name: c.name, fnNode: c.fnNode, kind: "component" });
    }
  }
  for (const h of hooks) {
    if (h.fnNode && !seenFns.has(h.fnNode)) {
      seenFns.add(h.fnNode);
      scopeEntries.push({ name: h.name, fnNode: h.fnNode, kind: "hook" });
    }
  }

  const pushSuspect = (rule, symbol, node, rangeOverride = null, extraMessage = null) => {
    const range = rangeOverride ?? nodeRange(node);
    const astHash = typeof node === "string"
      ? createHash("sha256").update(node, "utf8").digest("hex")
      : hashNormalizedAst(node);
    suspects.push({
      id: makeSuspectId(rule, relPath, symbol, astHash),
      rule,
      file: relPath,
      symbol,
      line: range.start.line,
      range,
      codeSnippet: snippetOf(text, range),
      astHash,
      message: extraMessage,
    });
  };

  // Resolve owning top-level symbol for any node
  function ownerFor(node) {
    const line = node.loc?.start.line ?? 0;
    for (const entry of scopeEntries) {
      const start = entry.fnNode.loc?.start.line ?? 0;
      const end = entry.fnNode.loc?.end.line ?? 0;
      if (line >= start && line <= end) return entry.name;
    }
    return "<module>";
  }

  // 1. Escape hatches in full AST
  walkSubtree(ast, visitorKeys, (node) => {
    if (isCallTo(node, EFFECT_HOOKS)) {
      pushSuspect("tier-b/use-effect", ownerFor(node), node, null, "Surviving useEffect/useLayoutEffect requires L2 external-system and cleanup review.");
    } else if (isCallTo(node, TIMER_APIS)) {
      pushSuspect("tier-b/timer-async", ownerFor(node), node, null, "Timer/async scheduling requires L2 review.");
    } else if (node.type === "TryStatement") {
      pushSuspect("tier-b/try-catch", ownerFor(node), node, null, "Local try/catch requires L2 error-owner review.");
    } else if (
      node.type === "TSAsExpression" &&
      node.expression?.type === "TSAsExpression" &&
      node.expression.typeAnnotation?.type === "TSUnknownKeyword"
    ) {
      pushSuspect("tier-b/type-escape", ownerFor(node), node, null, "Double assertion 'as unknown as T' requires L2 review.");
    }
  });

  // 2. @ts-expect-error comments
  for (const comment of ast.comments ?? []) {
    if (/@ts-expect-error\b/.test(comment.value)) {
      const range = {
        start: { line: comment.loc.start.line, column: comment.loc.start.column + 1 },
        end: { line: comment.loc.end.line, column: comment.loc.end.column + 1 },
      };
      pushSuspect("tier-b/type-escape", "<module>", `ts-expect-error:${comment.value.trim()}`, range, "@ts-expect-error requires L2 ledger tracking.");
    }
  }

  // 3. Control useRef + scale signals per component/hook
  for (const entry of scopeEntries) {
    let useStateCount = 0;
    walkSubtree(entry.fnNode.body, visitorKeys, (node) => {
      if (isCallTo(node, new Set(["useState"]))) {
        useStateCount += 1;
      }
      if (
        node.type === "VariableDeclarator" &&
        node.id?.type === "Identifier" &&
        isCallTo(node.init, new Set(["useRef"]))
      ) {
        const refName = node.id.name;
        if (!isDomOnlyRef(refName, entry.fnNode.body, visitorKeys) && !isLazyInitRef(refName, entry.fnNode.body, visitorKeys)) {
          pushSuspect("tier-b/control-ref", entry.name, node, null, `Control useRef '${refName}' requires L2 review.`);
        }
      }
    }, { stopAtNestedFunctions: true });

    if (useStateCount > thresholds.useState) {
      pushSuspect(
        "tier-b/scale-signal",
        entry.name,
        `scale:useState:${entry.name}:${useStateCount}`,
        nodeRange(entry.fnNode),
        `${entry.name} calls useState ${useStateCount} times (> ${thresholds.useState}).`
      );
    }

    if (entry.kind === "hook") {
      const retSize = countHookReturns(entry.fnNode, visitorKeys);
      if (retSize > thresholds.hookReturnSize) {
        pushSuspect(
          "tier-b/scale-signal",
          entry.name,
          `scale:hookReturn:${entry.name}:${retSize}`,
          nodeRange(entry.fnNode),
          `Hook ${entry.name} returns ${retSize} items (> ${thresholds.hookReturnSize}).`
        );
      }
    }
  }

  // 4. File-level effective line signal
  const effLines = countEffectiveLines(text);
  if (effLines > thresholds.fileLinesReview) {
    pushSuspect(
      "tier-b/scale-signal",
      "<file>",
      `scale:fileLines:review:${relPath}:${effLines}`,
      { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
      `File has ${effLines} effective lines (> ${thresholds.fileLinesReview} review threshold).`
    );
  } else if (effLines > thresholds.fileLinesWarn) {
    pushSuspect(
      "tier-b/scale-signal",
      "<file>",
      `scale:fileLines:warn:${relPath}:${effLines}`,
      { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
      `File has ${effLines} effective lines (> ${thresholds.fileLinesWarn} warn threshold).`
    );
  }

  return suspects;
}

function hunkTouchesRange(hunks, range) {
  if (!Array.isArray(hunks) || hunks.length === 0) return false;
  const start = range.start.line;
  const end = range.end.line;
  for (const hunk of hunks) {
    const hunkStart = hunk.newStart;
    if (hunk.newCount === 0) {
      if (hunkStart >= start && hunkStart <= end) return true;
      continue;
    }
    const hunkEnd = hunkStart + hunk.newCount - 1;
    if (hunkStart <= end && hunkEnd >= start) return true;
  }
  return false;
}

export async function scanSnapshotSuspects(ctx, probePolicy) {
  const changesByPath = new Map();
  for (const change of ctx.changes) {
    if (change?.newPath) {
      changesByPath.set(change.newPath, change);
    }
  }

  const suspects = [];
  const legacyUnchanged = [];
  const newOrModified = [];

  for (const fileEntry of ctx.afterFiles) {
    const relPath = fileEntry.path;
    if (!matchesEslintGlobs(relPath, probePolicy.files, probePolicy.ignores)) continue;
    const afterBytes = await ctx.readAfter(relPath);
    if (afterBytes === null) continue;
    const afterText = decodeUtf8Strict(afterBytes, relPath);
    const afterItems = extractFileSuspects(relPath, afterText, probePolicy.thresholds);
    if (afterItems.length === 0) continue;

    const change = changesByPath.get(relPath) ?? null;
    let beforeBuckets = new Map();
    if (change?.oldPath && change.kind !== "add") {
      const beforeBytes = await ctx.readBefore(change.oldPath);
      if (beforeBytes !== null) {
        try {
          const beforeText = decodeUtf8Strict(beforeBytes, change.oldPath);
          const beforeItems = extractFileSuspects(change.oldPath, beforeText, probePolicy.thresholds);
          for (const item of beforeItems) {
            const key = `${item.rule}\0${item.symbol}\0${item.astHash}`;
            beforeBuckets.set(key, (beforeBuckets.get(key) ?? 0) + 1);
          }
        } catch {
          beforeBuckets = new Map();
        }
      }
    } else if (!change) {
      // Unchanged file: every item is legacy unchanged
      for (const item of afterItems) {
        const key = `${item.rule}\0${item.symbol}\0${item.astHash}`;
        beforeBuckets.set(key, (beforeBuckets.get(key) ?? 0) + 1);
      }
    }

    for (const item of afterItems) {
      const key = `${item.rule}\0${item.symbol}\0${item.astHash}`;
      const remaining = beforeBuckets.get(key) ?? 0;
      const touched = change ? hunkTouchesRange(change.hunks, item.range) : false;
      if (remaining > 0 && !touched) {
        beforeBuckets.set(key, remaining - 1);
        const tagged = { ...item, status: "LEGACY_UNCHANGED" };
        suspects.push(tagged);
        legacyUnchanged.push(tagged);
      } else {
        const tagged = { ...item, status: "NEW_OR_MODIFIED_SUSPECT" };
        suspects.push(tagged);
        newOrModified.push(tagged);
      }
    }
  }

  suspects.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return { suspects, legacyUnchanged, newOrModified };
}

export async function runProbe(options, { packageRoot = path.resolve(new URL("../..", import.meta.url).pathname) } = {}) {
  const tool = await readToolMetadata(packageRoot);
  let ctx;
  try {
    ctx = await captureSnapshot({
      repoRoot: options.repoRoot,
      target: options.target ?? "worktree",
      base: options.base ?? null,
    });
    const { policy, policyHash } = await readPolicy(ctx, options.policyPath, []);
    const probePolicy = validateProbePolicy(policy.probe, { required: true });
    const scan = await scanSnapshotSuspects(ctx, probePolicy);
    await ctx.recheck();

    const payload = {
      schemaVersion: 1,
      outcome: "pass",
      diagnostics: [],
      snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash },
      tool,
      ledgerPath: probePolicy.ledgerPath,
      suspectsPath: probePolicy.suspectsPath,
      suspects: scan.suspects,
      legacyUnchanged: scan.legacyUnchanged,
      newOrModified: scan.newOrModified,
    };

    if (options.writeSuspects === true) {
      const outAbs = path.join(ctx.repoRoot, probePolicy.suspectsPath);
      await mkdir(path.dirname(outAbs), { recursive: true });
      await writeFile(outAbs, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    }

    return payload;
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "UNEXPECTED_ERROR";
    return buildRunReport({
      diagnostics: [toolError(code, String(error?.message || error))],
      snapshot: null,
      tool,
      checks: [],
    });
  } finally {
    if (ctx) {
      await ctx.cleanup().catch(() => {});
    }
  }
}
