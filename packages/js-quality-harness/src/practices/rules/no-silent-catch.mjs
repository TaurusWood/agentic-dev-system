function unwrapExpr(node) {
  let current = node;
  while (current) {
    if (
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSNonNullExpression" ||
      current.type === "ParenthesizedExpression"
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function isEmptyFakeReturn(node) {
  const expr = unwrapExpr(node);
  if (!expr) return true;
  if (expr.type === "Identifier" && expr.name === "undefined") return true;
  if (expr.type === "Literal" && expr.value === null) return true;
  if (expr.type === "ArrayExpression" && expr.elements.length === 0) return true;
  if (expr.type === "ObjectExpression" && expr.properties.length === 0) return true;
  return false;
}

function isSilentBlock(body) {
  if (!body || body.type !== "BlockStatement") return false;
  if (body.body.length === 0) return true;
  if (body.body.length === 1 && body.body[0].type === "ReturnStatement") {
    return isEmptyFakeReturn(body.body[0].argument);
  }
  return false;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow empty catch blocks, silent .catch handlers, and catch blocks returning empty fake literals.",
    },
    schema: [],
  },
  create(context) {
    return {
      CatchClause(node) {
        if (isSilentBlock(node.body)) {
          context.report({
            node,
            message: "Avoid silent catch blocks or returning empty fallback literals ([], {}, null, undefined); propagate or handle errors explicitly.",
          });
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee?.type !== "MemberExpression" ||
          callee.computed ||
          callee.property?.type !== "Identifier" ||
          callee.property.name !== "catch" ||
          node.arguments.length === 0
        ) {
          return;
        }
        const handler = unwrapExpr(node.arguments[0]);
        if (!handler || (handler.type !== "ArrowFunctionExpression" && handler.type !== "FunctionExpression")) {
          return;
        }
        if (handler.body.type === "BlockStatement") {
          if (isSilentBlock(handler.body)) {
            context.report({
              node,
              message: "Avoid silent .catch() handlers returning empty fallback literals; propagate or handle errors explicitly.",
            });
          }
        } else if (isEmptyFakeReturn(handler.body)) {
          context.report({
            node,
            message: "Avoid silent .catch() handlers returning empty fallback literals; propagate or handle errors explicitly.",
          });
        }
      },
    };
  },
};
