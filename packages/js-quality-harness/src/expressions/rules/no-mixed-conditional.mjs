import { unwrapTypeExpression } from "./type-expression.mjs";

function branchesAgain(branch) {
  const expression = unwrapTypeExpression(branch);
  // The core rule already reports an unwrapped ternary branch.
  return (
    expression.type === "LogicalExpression" ||
    (expression !== branch && expression.type === "ConditionalExpression")
  );
}

function isTernary(expression) {
  return unwrapTypeExpression(expression).type === "ConditionalExpression";
}

export default {
  meta: {
    type: "suggestion",
    schema: [],
    messages: {
      conditionalBranch:
        "Use an explicit branch or a named value for this ternary result.",
      logicalOperand:
        "Use an explicit branch or a named value for the ternary inside this logical expression.",
    },
  },
  create(context) {
    return {
      ConditionalExpression(node) {
        if (branchesAgain(node.consequent) || branchesAgain(node.alternate)) {
          context.report({ node, messageId: "conditionalBranch" });
        }
      },
      LogicalExpression(node) {
        if (isTernary(node.left) || isTernary(node.right)) {
          context.report({ node, messageId: "logicalOperand" });
        }
      },
    };
  },
};
