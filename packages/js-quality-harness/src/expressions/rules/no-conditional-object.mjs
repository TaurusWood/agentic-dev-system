import { unwrapTypeExpression } from "./type-expression.mjs";

function buildsObject(expression) {
  const value = unwrapTypeExpression(expression);
  return (
    value.type === "ObjectExpression" &&
    (value.properties.length > 1 ||
      value.properties.some(
        (property) =>
          property.type === "SpreadElement" ||
          property.computed ||
          property.method ||
          property.kind !== "init" ||
          /^(ArrowFunctionExpression|FunctionExpression)$/.test(
            unwrapTypeExpression(property.value).type
          )
      ))
  );
}

export default {
  meta: {
    type: "suggestion",
    schema: [],
    messages: {
      objectBranch:
        "Build this object in an explicit branch. A ternary can select named or simple values.",
    },
  },
  create(context) {
    return {
      ConditionalExpression(node) {
        if (!buildsObject(node.consequent) && !buildsObject(node.alternate)) {
          return;
        }
        context.report({ node, messageId: "objectBranch" });
      },
    };
  },
};
