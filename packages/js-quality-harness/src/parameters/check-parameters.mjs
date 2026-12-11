import { HarnessError, resultOutcome, toolError } from "../result.mjs";
import { hashNormalizedAst, hashNormalizedFunctionStructure } from "../syntax/ast-hash.mjs";
import {
  buildLineIndex,
  buildUnchangedLineMap,
  formatTokenSpan,
  getBoundaryTokens,
  mapTokenToBeforeSpan,
} from "../syntax/diff.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";
import { validateParametersPolicy } from "./policy.mjs";

const FUNCTION_NODE_TYPES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
  "TSDeclareFunction",
  "TSFunctionType",
]);

const METHOD_OR_PROP_PARENTS = new Set([
  "Property",
  "MethodDefinition",
  "PropertyDefinition",
  "TSPropertySignature",
  "TSMethodSignature",
]);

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

function compareRanges(a, b) {
  return (
    (a?.start.line ?? 0) - (b?.start.line ?? 0) ||
    (a?.start.column ?? 0) - (b?.start.column ?? 0) ||
    (a?.end.line ?? 0) - (b?.end.line ?? 0) ||
    (a?.end.column ?? 0) - (b?.end.column ?? 0)
  );
}

function compareCandidates(a, b) {
  return compareStrings(a.path, b.path) || compareRanges(a.range, b.range) || a.count - b.count;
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
    id: "parameters",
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

function parameterViolation(relPath, range, metric, message) {
  return {
    kind: "violation",
    code: "RULE_VIOLATION",
    rule: "max-params",
    message,
    path: relPath,
    range,
    scope: null,
    metric,
  };
}

function incomparableError(relPath, range, metric, message) {
  return {
    kind: "tool-error",
    code: "INCOMPARABLE",
    rule: "max-params",
    message,
    path: relPath,
    range,
    scope: null,
    metric,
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

/**
 * Count effective parameters matching ESLint 10.13.0 core `max-params` with `countThis: "except-void"`.
 */
function countEffectiveParams(node) {
  const params = Array.isArray(node.params) ? node.params : [];
  const first = params[0];
  const isVoidThis =
    first &&
    first.type === "Identifier" &&
    first.name === "this" &&
    first.typeAnnotation?.typeAnnotation?.type === "TSVoidKeyword";
  return isVoidThis ? params.length - 1 : params.length;
}

function toJsonRange(startLoc, endLoc) {
  return {
    start: { line: startLoc.line, column: startLoc.column + 1 },
    end: { line: endLoc.line, column: endLoc.column + 1 },
  };
}

function isOpeningParenToken(token) {
  return token.type === "Punctuator" && token.value === "(";
}

function isArrowToken(token) {
  return token.type === "Punctuator" && token.value === "=>";
}

function findFirstTokenIndexAtOrAfter(tokens, offset) {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].range[0] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findLastTokenIndexAtOrBefore(tokens, endOffset) {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].range[1] <= endOffset) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function findFirstTokenInRange(tokens, startOffset, endOffset, predicate = null) {
  let idx = findFirstTokenIndexAtOrAfter(tokens, startOffset);
  while (idx < tokens.length && tokens[idx].range[1] <= endOffset) {
    if (!predicate || predicate(tokens[idx])) return tokens[idx];
    idx += 1;
  }
  return null;
}

function findLastTokenBefore(tokens, beforeOffset, predicate = null) {
  let idx = findLastTokenIndexAtOrBefore(tokens, beforeOffset);
  while (idx >= 0) {
    if (!predicate || predicate(tokens[idx])) return tokens[idx];
    idx -= 1;
  }
  return null;
}

function getOpeningParenOrParamToken(node, tokens) {
  if (node.type === "ArrowFunctionExpression" && Array.isArray(node.params) && node.params.length === 1) {
    const paramRange = node.params[0].range;
    if (paramRange) {
      const argToken = findFirstTokenInRange(tokens, paramRange[0], paramRange[1]);
      if (argToken) {
        const beforeIdx = findLastTokenIndexAtOrBefore(tokens, argToken.range[0]);
        if (beforeIdx >= 0 && isOpeningParenToken(tokens[beforeIdx])) {
          return tokens[beforeIdx];
        }
        return argToken;
      }
    }
  }
  const searchStart = node.typeParameters?.range
    ? node.typeParameters.range[1]
    : node.id?.range
      ? node.id.range[1]
      : node.range[0];
  return findFirstTokenInRange(tokens, searchStart, node.range[1], isOpeningParenToken);
}

/**
 * Compute 1-based end-exclusive function head range matching ESLint's `getFunctionHeadLoc`.
 */
function getFunctionHeadRange(node, parent, tokens) {
  if (Array.isArray(tokens) && tokens.length > 0 && node.range) {
    if (parent && METHOD_OR_PROP_PARENTS.has(parent.type) && parent.value === node && parent.loc) {
      const openParen = getOpeningParenOrParamToken(node, tokens);
      if (openParen) {
        return toJsonRange(parent.loc.start, openParen.loc.start);
      }
    } else if (node.type === "ArrowFunctionExpression" && node.body?.range) {
      const arrow = findLastTokenBefore(tokens, node.body.range[0], isArrowToken);
      if (arrow) {
        return toJsonRange(arrow.loc.start, arrow.loc.end);
      }
    } else if (node.type === "TSFunctionType") {
      const returnStart = node.returnType?.typeAnnotation?.range?.[0] ?? node.returnType?.range?.[0];
      if (typeof returnStart === "number") {
        const arrow = findLastTokenBefore(tokens, returnStart, isArrowToken);
        if (arrow) {
          return toJsonRange(arrow.loc.start, arrow.loc.end);
        }
      }
    } else if (node.loc) {
      const openParen = getOpeningParenOrParamToken(node, tokens);
      if (openParen) {
        return toJsonRange(node.loc.start, openParen.loc.start);
      }
    }
  }
  return toJsonRange(node.loc.start, node.loc.end);
}

function getStaticKeyName(keyNode, computed) {
  if (!keyNode) return null;
  if (!computed) {
    if (keyNode.type === "Identifier") return keyNode.name;
    if (keyNode.type === "PrivateIdentifier") return `#${keyNode.name}`;
    if (keyNode.type === "Literal") return String(keyNode.value);
    return null;
  }
  if (keyNode.type === "Literal" && (typeof keyNode.value === "string" || typeof keyNode.value === "number")) {
    return String(keyNode.value);
  }
  return null;
}

function getFunctionOwnName(node, parent, grandparent) {
  if (node.type === "FunctionDeclaration" || node.type === "TSDeclareFunction") {
    if (node.id?.type === "Identifier") return `fn:${node.id.name}`;
    if (parent?.type === "ExportDefaultDeclaration" && parent.declaration === node) return "export-default";
    return null;
  }
  if (node.type === "FunctionExpression") {
    if (parent?.type === "MethodDefinition" && parent.value === node) {
      const key = getStaticKeyName(parent.key, parent.computed);
      return key !== null ? `method:${parent.static ? "static:" : ""}${parent.kind}:${key}` : null;
    }
    if ((parent?.type === "PropertyDefinition" || parent?.type === "AccessorProperty") && parent.value === node) {
      const key = getStaticKeyName(parent.key, parent.computed);
      return key !== null ? `field:${parent.static ? "static:" : ""}${key}` : null;
    }
    if (parent?.type === "Property" && parent.value === node) {
      const key = getStaticKeyName(parent.key, parent.computed);
      return key !== null ? `prop:${parent.kind}:${key}` : null;
    }
    if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id?.type === "Identifier") {
      return `var:${parent.id.name}`;
    }
    if (parent?.type === "ExportDefaultDeclaration" && parent.declaration === node) {
      return "export-default";
    }
    if (node.id?.type === "Identifier") {
      return `fn-expr:${node.id.name}`;
    }
    return null;
  }
  if (node.type === "ArrowFunctionExpression") {
    if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id?.type === "Identifier") {
      return `var:${parent.id.name}`;
    }
    if ((parent?.type === "PropertyDefinition" || parent?.type === "AccessorProperty") && parent.value === node) {
      const key = getStaticKeyName(parent.key, parent.computed);
      return key !== null ? `field:${parent.static ? "static:" : ""}${key}` : null;
    }
    if (parent?.type === "Property" && parent.value === node) {
      const key = getStaticKeyName(parent.key, parent.computed);
      return key !== null ? `prop:${parent.kind}:${key}` : null;
    }
    if (parent?.type === "ExportDefaultDeclaration" && parent.declaration === node) {
      return "export-default";
    }
    return null;
  }
  if (node.type === "TSFunctionType") {
    if (parent?.type === "TSTypeAliasDeclaration" && parent.typeAnnotation === node && parent.id?.type === "Identifier") {
      return `type:${parent.id.name}`;
    }
    if (
      parent?.type === "TSTypeAnnotation" &&
      parent.typeAnnotation === node &&
      grandparent?.type === "TSPropertySignature" &&
      grandparent.typeAnnotation === parent
    ) {
      const key = getStaticKeyName(grandparent.key, grandparent.computed);
      return key !== null ? `ts-prop:${key}` : null;
    }
    return null;
  }
  return null;
}

function getNamedContainerSegment(node, parent) {
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    if (node.id?.type === "Identifier") return `class:${node.id.name}`;
    if (parent?.type === "VariableDeclarator" && parent.init === node && parent.id?.type === "Identifier") {
      return `class:${parent.id.name}`;
    }
    if (parent?.type === "ExportDefaultDeclaration" && parent.declaration === node) {
      return "class:default";
    }
    return "class:<anon>";
  }
  if (node.type === "TSInterfaceDeclaration" && node.id?.type === "Identifier") {
    return `interface:${node.id.name}`;
  }
  if (node.type === "TSModuleDeclaration") {
    if (node.id?.type === "Identifier") return `namespace:${node.id.name}`;
    if (node.id?.type === "Literal") return `namespace:${String(node.id.value)}`;
    return "namespace:<anon>";
  }
  return null;
}

/**
 * Collect all target function nodes and enclosing owner metadata from a parsed AST.
 */
function collectFunctionsFromAst(ast, visitorKeys) {
  const functions = [];
  const containerCounts = new Map();

  function recordContainer(containerKey) {
    containerCounts.set(containerKey, (containerCounts.get(containerKey) ?? 0) + 1);
  }

  function visit(node, parent, grandparent, ownerSegments, ancestorOwners, parentFnIndex) {
    if (!node || typeof node !== "object" || typeof node.type !== "string") return;

    let nextOwnerSegments = ownerSegments;
    let nextAncestorOwners = ancestorOwners;
    let nextParentFnIndex = parentFnIndex;

    if (FUNCTION_NODE_TYPES.has(node.type)) {
      const index = functions.length;
      const ownName = getFunctionOwnName(node, parent, grandparent);
      const hasAnonAncestor = ownerSegments.some((seg) => seg.includes("<anon>"));
      const stableOwnerKey =
        ownName !== null && !hasAnonAncestor
          ? `${ownerSegments.join("/")}|${node.type}|${ownName}`
          : null;

      const record = {
        index,
        node,
        nodeType: node.type,
        count: countEffectiveParams(node),
        range: getFunctionHeadRange(node, parent, ast.tokens),
        ownName,
        ownerSegments,
        stableOwnerKey,
        ancestorOwners,
        parentFnIndex,
        astHash: hashNormalizedAst(node),
        structureHash: hashNormalizedFunctionStructure(node),
      };
      functions.push(record);

      const fnSeg = `fn:${node.type}:${ownName ?? "<anon>"}`;
      nextOwnerSegments = [...ownerSegments, fnSeg];
      nextAncestorOwners = [...ancestorOwners, { kind: "fn", fnIndex: index }];
      nextParentFnIndex = index;
    } else {
      const containerSeg = getNamedContainerSegment(node, parent);
      if (containerSeg) {
        nextOwnerSegments = [...ownerSegments, containerSeg];
        if (!containerSeg.includes("<anon>") && !ownerSegments.some((seg) => seg.includes("<anon>"))) {
          const containerKey = nextOwnerSegments.join("/");
          recordContainer(containerKey);
          nextAncestorOwners = [
            ...ancestorOwners,
            { kind: "container", containerKey, parentFnIndex },
          ];
        }
      }
    }

    const keys = visitorKeys?.[node.type] ?? Object.keys(node);
    for (const key of keys) {
      if (key === "parent" || key === "loc" || key === "range" || key === "tokens" || key === "comments") {
        continue;
      }
      const child = node[key];
      if (!child) continue;

      let childOwnerSegments = nextOwnerSegments;
      let childAncestorOwners = nextAncestorOwners;

      if (
        node.type === "VariableDeclarator" &&
        key === "init" &&
        node.id?.type === "Identifier" &&
        child &&
        child.type !== "FunctionExpression" &&
        child.type !== "ArrowFunctionExpression" &&
        child.type !== "ClassExpression"
      ) {
        const seg = `var:${node.id.name}`;
        childOwnerSegments = [...nextOwnerSegments, seg];
        if (!nextOwnerSegments.some((s) => s.includes("<anon>"))) {
          const containerKey = childOwnerSegments.join("/");
          recordContainer(containerKey);
          childAncestorOwners = [
            ...nextAncestorOwners,
            { kind: "container", containerKey, parentFnIndex: nextParentFnIndex },
          ];
        }
      } else if (
        node.type === "TSTypeAliasDeclaration" &&
        key === "typeAnnotation" &&
        node.id?.type === "Identifier" &&
        child &&
        child.type !== "TSFunctionType"
      ) {
        const seg = `type:${node.id.name}`;
        childOwnerSegments = [...nextOwnerSegments, seg];
        if (!nextOwnerSegments.some((s) => s.includes("<anon>"))) {
          const containerKey = childOwnerSegments.join("/");
          recordContainer(containerKey);
          childAncestorOwners = [
            ...nextAncestorOwners,
            { kind: "container", containerKey, parentFnIndex: nextParentFnIndex },
          ];
        }
      } else if (
        (node.type === "PropertyDefinition" ||
          node.type === "AccessorProperty" ||
          node.type === "MethodDefinition" ||
          node.type === "Property") &&
        key === "value" &&
        child &&
        child.type !== "FunctionExpression" &&
        child.type !== "ArrowFunctionExpression"
      ) {
        const propKey = getStaticKeyName(node.key, node.computed);
        if (propKey !== null) {
          const seg = `member:${propKey}`;
          childOwnerSegments = [...nextOwnerSegments, seg];
          if (!nextOwnerSegments.some((s) => s.includes("<anon>"))) {
            const containerKey = childOwnerSegments.join("/");
            recordContainer(containerKey);
            childAncestorOwners = [
              ...nextAncestorOwners,
              { kind: "container", containerKey, parentFnIndex: nextParentFnIndex },
            ];
          }
        }
      } else if (
        node.type === "TSPropertySignature" &&
        key === "typeAnnotation" &&
        child?.type === "TSTypeAnnotation" &&
        child.typeAnnotation?.type !== "TSFunctionType"
      ) {
        const propKey = getStaticKeyName(node.key, node.computed);
        if (propKey !== null) {
          const seg = `ts-prop:${propKey}`;
          childOwnerSegments = [...nextOwnerSegments, seg];
          if (!nextOwnerSegments.some((s) => s.includes("<anon>"))) {
            const containerKey = childOwnerSegments.join("/");
            recordContainer(containerKey);
            childAncestorOwners = [
              ...nextAncestorOwners,
              { kind: "container", containerKey, parentFnIndex: nextParentFnIndex },
            ];
          }
        }
      }

      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item.type === "string") {
            visit(item, node, parent, childOwnerSegments, childAncestorOwners, nextParentFnIndex);
          }
        }
      } else if (typeof child === "object" && typeof child.type === "string") {
        visit(child, node, parent, childOwnerSegments, childAncestorOwners, nextParentFnIndex);
      }
    }
  }

  visit(ast, null, null, [], [], null);
  return { functions, containerCounts };
}

function addGrouped(map, key, item) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(item);
}

/**
 * Match functions 1-to-1 between `before` and `after`:
 * Pass 0: unchanged (exact mapped boundary tokens + normalized AST hash) -> excluded from touched checks
 * Pass 1: stable-owner (unique `(ownerPath, nodeType, ownName)` in FULL before and FULL after inventories)
 * Pass 2: unchanged-span (unique `(nodeType, mappedFirstSpan, mappedLastSpan)` among remaining)
 * Pass 3: unique-structure (unique `(nodeType, structureHash)` among remaining)
 */
function matchFunctionsBetweenVersions({
  beforeFunctions,
  afterFunctions,
  beforeTokens,
  afterTokens,
  beforeText,
  afterText,
  hunks,
}) {
  const pairedAfterToBefore = new Map();
  const pairedBeforeToAfter = new Map();
  const pairingKindByAfter = new Map();

  const pair = (afterFn, beforeFn, kind) => {
    pairedAfterToBefore.set(afterFn.index, beforeFn.index);
    pairedBeforeToAfter.set(beforeFn.index, afterFn.index);
    pairingKindByAfter.set(afterFn.index, kind);
  };

  if (beforeFunctions.length === 0 || afterFunctions.length === 0) {
    return { pairedAfterToBefore, pairedBeforeToAfter, pairingKindByAfter };
  }

  const afterToBefore =
    beforeText !== null
      ? buildUnchangedLineMap(hunks, buildLineIndex(beforeText), buildLineIndex(afterText))
      : new Map();

  // Pass 0: untouched / comment-or-whitespace-only shifted functions
  const beforeUnchangedIndex = new Map();
  for (const beforeFn of beforeFunctions) {
    const boundary = getBoundaryTokens(beforeTokens, beforeFn.node);
    if (!boundary) continue;
    const key = [
      beforeFn.nodeType,
      beforeFn.astHash,
      formatTokenSpan(boundary.firstToken),
      formatTokenSpan(boundary.lastToken),
    ].join("\0");
    addGrouped(beforeUnchangedIndex, key, beforeFn);
  }

  for (const afterFn of afterFunctions) {
    const boundary = getBoundaryTokens(afterTokens, afterFn.node);
    if (!boundary) continue;
    const mappedFirst = mapTokenToBeforeSpan(boundary.firstToken, afterToBefore);
    const mappedLast = mapTokenToBeforeSpan(boundary.lastToken, afterToBefore);
    if (!mappedFirst || !mappedLast) continue;
    const key = [afterFn.nodeType, afterFn.astHash, mappedFirst, mappedLast].join("\0");
    const matches = beforeUnchangedIndex.get(key);
    if (matches && matches.length === 1 && !pairedBeforeToAfter.has(matches[0].index)) {
      pair(afterFn, matches[0], "unchanged");
    }
  }

  // Pass 1: stable-owner (uniqueness verified against FULL inventories so overloads never pair blindly)
  const fullBeforeOwnerCounts = new Map();
  const fullBeforeByOwner = new Map();
  for (const beforeFn of beforeFunctions) {
    if (!beforeFn.stableOwnerKey) continue;
    fullBeforeOwnerCounts.set(
      beforeFn.stableOwnerKey,
      (fullBeforeOwnerCounts.get(beforeFn.stableOwnerKey) ?? 0) + 1
    );
    fullBeforeByOwner.set(beforeFn.stableOwnerKey, beforeFn);
  }

  const fullAfterOwnerCounts = new Map();
  for (const afterFn of afterFunctions) {
    if (!afterFn.stableOwnerKey) continue;
    fullAfterOwnerCounts.set(
      afterFn.stableOwnerKey,
      (fullAfterOwnerCounts.get(afterFn.stableOwnerKey) ?? 0) + 1
    );
  }

  for (const afterFn of afterFunctions) {
    if (pairedAfterToBefore.has(afterFn.index) || !afterFn.stableOwnerKey) continue;
    if (
      fullBeforeOwnerCounts.get(afterFn.stableOwnerKey) === 1 &&
      fullAfterOwnerCounts.get(afterFn.stableOwnerKey) === 1
    ) {
      const beforeFn = fullBeforeByOwner.get(afterFn.stableOwnerKey);
      if (beforeFn && !pairedBeforeToAfter.has(beforeFn.index)) {
        pair(afterFn, beforeFn, "stable-owner");
      }
    }
  }

  // Pass 2: unchanged-span (boundary syntax tokens map cleanly across unchanged lines)
  const remBeforeBySpan = new Map();
  for (const beforeFn of beforeFunctions) {
    if (pairedBeforeToAfter.has(beforeFn.index)) continue;
    const boundary = getBoundaryTokens(beforeTokens, beforeFn.node);
    if (!boundary) continue;
    const key = [
      beforeFn.nodeType,
      formatTokenSpan(boundary.firstToken),
      formatTokenSpan(boundary.lastToken),
    ].join("\0");
    addGrouped(remBeforeBySpan, key, beforeFn);
  }

  const remAfterBySpan = new Map();
  for (const afterFn of afterFunctions) {
    if (pairedAfterToBefore.has(afterFn.index)) continue;
    const boundary = getBoundaryTokens(afterTokens, afterFn.node);
    if (!boundary) continue;
    const mappedFirst = mapTokenToBeforeSpan(boundary.firstToken, afterToBefore);
    const mappedLast = mapTokenToBeforeSpan(boundary.lastToken, afterToBefore);
    if (!mappedFirst || !mappedLast) continue;
    const key = [afterFn.nodeType, mappedFirst, mappedLast].join("\0");
    addGrouped(remAfterBySpan, key, afterFn);
  }

  for (const [key, afterList] of remAfterBySpan.entries()) {
    if (afterList.length !== 1) continue;
    const beforeList = remBeforeBySpan.get(key);
    if (!beforeList || beforeList.length !== 1) continue;
    const afterFn = afterList[0];
    const beforeFn = beforeList[0];
    if (!pairedAfterToBefore.has(afterFn.index) && !pairedBeforeToAfter.has(beforeFn.index)) {
      pair(afterFn, beforeFn, "unchanged-span");
    }
  }

  // Pass 3: unique-structure (normalized AST ignoring own binding name, loc/range, comments)
  const remBeforeByStruct = new Map();
  for (const beforeFn of beforeFunctions) {
    if (pairedBeforeToAfter.has(beforeFn.index)) continue;
    const key = `${beforeFn.nodeType}\0${beforeFn.structureHash}`;
    addGrouped(remBeforeByStruct, key, beforeFn);
  }

  const remAfterByStruct = new Map();
  for (const afterFn of afterFunctions) {
    if (pairedAfterToBefore.has(afterFn.index)) continue;
    const key = `${afterFn.nodeType}\0${afterFn.structureHash}`;
    addGrouped(remAfterByStruct, key, afterFn);
  }

  for (const [key, afterList] of remAfterByStruct.entries()) {
    if (afterList.length !== 1) continue;
    const beforeList = remBeforeByStruct.get(key);
    if (!beforeList || beforeList.length !== 1) continue;
    const afterFn = afterList[0];
    const beforeFn = beforeList[0];
    if (!pairedAfterToBefore.has(afterFn.index) && !pairedBeforeToAfter.has(beforeFn.index)) {
      pair(afterFn, beforeFn, "unique-structure");
    }
  }

  return { pairedAfterToBefore, pairedBeforeToAfter, pairingKindByAfter };
}

function getNearestPairedOwnerForAfter(afterFn, pairedAfterToBefore, beforeContainerCounts, afterContainerCounts) {
  for (let i = afterFn.ancestorOwners.length - 1; i >= 0; i -= 1) {
    const owner = afterFn.ancestorOwners[i];
    if (owner.kind === "fn") {
      if (pairedAfterToBefore.has(owner.fnIndex)) {
        return `fn:${pairedAfterToBefore.get(owner.fnIndex)}`;
      }
    } else if (owner.kind === "container") {
      const parentOk = owner.parentFnIndex === null || pairedAfterToBefore.has(owner.parentFnIndex);
      if (
        parentOk &&
        beforeContainerCounts.get(owner.containerKey) === 1 &&
        afterContainerCounts.get(owner.containerKey) === 1
      ) {
        return `container:${owner.containerKey}`;
      }
    }
  }
  return null;
}

function getNearestPairedOwnerForBefore(beforeFn, pairedBeforeToAfter, beforeContainerCounts, afterContainerCounts) {
  for (let i = beforeFn.ancestorOwners.length - 1; i >= 0; i -= 1) {
    const owner = beforeFn.ancestorOwners[i];
    if (owner.kind === "fn") {
      if (pairedBeforeToAfter.has(owner.fnIndex)) {
        return `fn:${owner.fnIndex}`;
      }
    } else if (owner.kind === "container") {
      const parentOk = owner.parentFnIndex === null || pairedBeforeToAfter.has(owner.parentFnIndex);
      if (
        parentOk &&
        beforeContainerCounts.get(owner.containerKey) === 1 &&
        afterContainerCounts.get(owner.containerKey) === 1
      ) {
        return `container:${owner.containerKey}`;
      }
    }
  }
  return null;
}

/**
 * Evaluate ESLint 10.13.0 `max-params` (`countThis: "except-void"`) on changed matched files
 * with 1-to-1 pairing and ambiguity detection.
 */
export async function checkParameters(ctx, policy) {
  let validatedPolicy;
  try {
    validateContext(ctx);
    validatedPolicy = validateParametersPolicy(policy, { required: true });
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "INVALID_ARGUMENT";
    return emptyResult([toolError(code, String(error?.message || error))], null);
  }

  const limit = validatedPolicy.limit;
  const changesByAfterPath = new Map();
  for (const change of ctx.changes) {
    if (change && change.newPath && (change.kind === "add" || change.kind === "modify" || change.kind === "rename")) {
      changesByAfterPath.set(change.newPath, change);
    }
  }

  const diagnostics = [];
  let filesExamined = 0;

  for (const fileEntry of ctx.afterFiles) {
    const relPath = fileEntry.path;
    if (!matchesEslintGlobs(relPath, validatedPolicy.files, validatedPolicy.ignores)) {
      continue;
    }
    const change = changesByAfterPath.get(relPath) ?? null;
    if (!change) {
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

    const parsedAfter = parseAndLintWithEslint(relPath, afterText, {
      plugins: {},
      rules: {},
      targetNodeTypes: FUNCTION_NODE_TYPES,
    });
    if (parsedAfter.syntaxError) {
      diagnostics.push(
        syntaxToolError(relPath, parsedAfter.syntaxError.message, parsedAfter.syntaxError.range)
      );
      continue;
    }

    const afterCollected = collectFunctionsFromAst(parsedAfter.ast, parsedAfter.visitorKeys);
    const afterFunctions = afterCollected.functions;

    if (afterFunctions.length === 0) {
      continue;
    }

    let beforeText = null;
    let parsedBefore = null;
    let beforeCollected = { functions: [], containerCounts: new Map() };
    const beforePath = change.oldPath;

    if (change.kind !== "add" && beforePath) {
      const beforeBytes = await ctx.readBefore(beforePath);
      if (beforeBytes !== null) {
        try {
          beforeText = decodeUtf8Strict(beforeBytes, beforePath);
          parsedBefore = parseAndLintWithEslint(beforePath, beforeText, {
            plugins: {},
            rules: {},
            targetNodeTypes: FUNCTION_NODE_TYPES,
          });
          if (parsedBefore && !parsedBefore.syntaxError && parsedBefore.ast) {
            beforeCollected = collectFunctionsFromAst(parsedBefore.ast, parsedBefore.visitorKeys);
          } else {
            beforeText = null;
            parsedBefore = null;
          }
        } catch {
          beforeText = null;
          parsedBefore = null;
          beforeCollected = { functions: [], containerCounts: new Map() };
        }
      }
    }

    const beforeFunctions = beforeCollected.functions;
    const { pairedAfterToBefore, pairedBeforeToAfter, pairingKindByAfter } =
      matchFunctionsBetweenVersions({
        beforeFunctions,
        afterFunctions,
        beforeTokens: parsedBefore?.ast?.tokens ?? [],
        afterTokens: parsedAfter.ast.tokens ?? [],
        beforeText,
        afterText,
        hunks: change.hunks,
      });

    const unmatchedBefore = beforeFunctions.filter((fn) => !pairedBeforeToAfter.has(fn.index));

    for (const afterFn of afterFunctions) {
      const pairingKind = pairingKindByAfter.get(afterFn.index) ?? null;
      if (pairingKind === "unchanged") {
        continue;
      }
      if (afterFn.count <= limit) {
        continue;
      }

      if (pairingKind !== null) {
        const beforeFn = beforeFunctions[pairedAfterToBefore.get(afterFn.index)];
        if (afterFn.count > beforeFn.count) {
          diagnostics.push(
            parameterViolation(
              relPath,
              afterFn.range,
              {
                before: beforeFn.count,
                after: afterFn.count,
                limit,
                match: pairingKind,
                candidates: [],
              },
              `Function has too many parameters (${afterFn.count}). Maximum allowed is ${limit} (increased from ${beforeFn.count}).`
            )
          );
        }
        continue;
      }

      const nearestPairedOwner = getNearestPairedOwnerForAfter(
        afterFn,
        pairedAfterToBefore,
        beforeCollected.containerCounts,
        afterCollected.containerCounts
      );

      const candidateNodes = unmatchedBefore.filter((beforeFn) => {
        if (beforeFn.nodeType !== afterFn.nodeType) return false;
        if (nearestPairedOwner === null) return true;
        return (
          getNearestPairedOwnerForBefore(
            beforeFn,
            pairedBeforeToAfter,
            beforeCollected.containerCounts,
            afterCollected.containerCounts
          ) === nearestPairedOwner
        );
      });

      const candidates = candidateNodes
        .map((beforeFn) => ({
          path: beforePath,
          range: beforeFn.range,
          count: beforeFn.count,
        }))
        .sort(compareCandidates);

      if (candidates.length === 0) {
        diagnostics.push(
          parameterViolation(
            relPath,
            afterFn.range,
            {
              before: null,
              after: afterFn.count,
              limit,
              match: "new",
              candidates: [],
            },
            `Function has too many parameters (${afterFn.count}). Maximum allowed is ${limit}.`
          )
        );
      } else if (candidates.every((c) => afterFn.count > c.count)) {
        diagnostics.push(
          parameterViolation(
            relPath,
            afterFn.range,
            {
              before: null,
              after: afterFn.count,
              limit,
              match: "ambiguous",
              candidates,
            },
            `Function has too many parameters (${afterFn.count}). Maximum allowed is ${limit} (exceeds all ${candidates.length} unmatched prior candidate(s)).`
          )
        );
      } else {
        diagnostics.push(
          incomparableError(
            relPath,
            afterFn.range,
            {
              before: null,
              after: afterFn.count,
              limit,
              match: "ambiguous",
              candidates,
            },
            `Cannot determine parameter baseline for function (${afterFn.count} > ${limit}); ${candidates.length} unmatched prior candidate(s) include count >= ${afterFn.count}.`
          )
        );
      }
    }
  }

  diagnostics.sort(compareDiagnostics);
  return emptyResult(diagnostics, filesExamined);
}
