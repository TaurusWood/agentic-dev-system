const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

function getFunctionName(node) {
  if (node.id?.name) return node.id.name;
  const parent = node.parent;
  if (parent?.type === "VariableDeclarator" && parent.id?.type === "Identifier") {
    return parent.id.name;
  }
  if (parent?.type === "MethodDefinition" && parent.key?.type === "Identifier") {
    return parent.key.name;
  }
  if (parent?.type === "Property" && parent.key?.type === "Identifier") {
    return parent.key.name;
  }
  return null;
}

function isElseIf(node) {
  return node.type === "IfStatement" && node.parent?.type === "IfStatement" && node.parent.alternate === node;
}

function computeCognitiveComplexity(fnNode, visitorKeys) {
  const fnName = getFunctionName(fnNode);
  let complexity = 0;

  function countLogicalSequence(node, currentOp) {
    if (!node) return;
    if (node.type === "LogicalExpression") {
      if (node.operator !== currentOp) {
        complexity += 1;
      }
      countLogicalSequence(node.left, node.operator);
      countLogicalSequence(node.right, node.operator);
      return;
    }
    walk(node, 0, true);
  }

  function walk(node, nesting, skipSelfLogical = false) {
    if (!node || typeof node !== "object") return;
    if (node !== fnNode && FUNCTION_NODES.has(node.type)) {
      // Nested functions increase nesting for their own constructs, tracked independently in ESLint visitor.
      return;
    }

    let nextNesting = nesting;
    if (node.type === "IfStatement") {
      if (isElseIf(node)) {
        complexity += 1;
      } else {
        complexity += 1 + nesting;
        nextNesting = nesting + 1;
      }
      walk(node.test, nesting);
      walk(node.consequent, nextNesting);
      if (node.alternate) {
        if (node.alternate.type !== "IfStatement") {
          complexity += 1;
          walk(node.alternate, nextNesting);
        } else {
          walk(node.alternate, nesting);
        }
      }
      return;
    }

    if (
      node.type === "ForStatement" ||
      node.type === "ForInStatement" ||
      node.type === "ForOfStatement" ||
      node.type === "WhileStatement" ||
      node.type === "DoWhileStatement" ||
      node.type === "SwitchStatement" ||
      node.type === "CatchClause"
    ) {
      complexity += 1 + nesting;
      nextNesting = nesting + 1;
    } else if (node.type === "ConditionalExpression") {
      complexity += 1 + nesting;
      nextNesting = nesting + 1;
    } else if (node.type === "LogicalExpression" && !skipSelfLogical) {
      countLogicalSequence(node, null);
      return;
    } else if (
      (node.type === "BreakStatement" || node.type === "ContinueStatement") &&
      node.label
    ) {
      complexity += 1;
    } else if (
      fnName &&
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === fnName
    ) {
      complexity += 1;
    }

    const keys = visitorKeys?.[node.type] ?? Object.keys(node);
    for (const key of keys) {
      if (SKIP_KEYS.has(key)) continue;
      const child = node[key];
      if (!child) continue;
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item && typeof item.type === "string") {
            walk(item, nextNesting);
          }
        }
      } else if (typeof child === "object" && typeof child.type === "string") {
        walk(child, nextNesting);
      }
    }
  }

  if (fnNode.body) {
    walk(fnNode.body, 0);
  }
  return complexity;
}

export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Limit cognitive complexity of functions.",
    },
    schema: [
      {
        type: "object",
        properties: {
          max: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const max = context.options[0]?.max ?? 15;
    const visitorKeys = context.sourceCode?.visitorKeys;

    function check(node) {
      const score = computeCognitiveComplexity(node, visitorKeys);
      if (score > max) {
        const name = getFunctionName(node) ?? "<anonymous>";
        context.report({
          node,
          message: `Function '${name}' has cognitive complexity ${score}; maximum allowed is ${max}.`,
        });
      }
    }

    return {
      FunctionDeclaration: check,
      FunctionExpression: check,
      ArrowFunctionExpression: check,
    };
  },
};
