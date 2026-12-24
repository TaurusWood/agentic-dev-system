export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow using array map index parameter as JSX key.",
    },
    schema: [],
  },
  create(context) {
    const indexStack = [];

    function pushMapCallback(node) {
      const parent = node.parent;
      const isMapCall =
        parent?.type === "CallExpression" &&
        parent.callee?.type === "MemberExpression" &&
        !parent.computed &&
        parent.callee.property?.type === "Identifier" &&
        parent.callee.property.name === "map" &&
        parent.arguments[0] === node;
      if (isMapCall && node.params.length >= 2 && node.params[1]?.type === "Identifier") {
        indexStack.push(node.params[1].name);
      } else {
        indexStack.push(null);
      }
    }

    function popMapCallback() {
      indexStack.pop();
    }

    return {
      ArrowFunctionExpression: pushMapCallback,
      "ArrowFunctionExpression:exit": popMapCallback,
      FunctionExpression: pushMapCallback,
      "FunctionExpression:exit": popMapCallback,
      JSXAttribute(node) {
        if (node.name?.type !== "JSXIdentifier" || node.name.name !== "key") return;
        const val = node.value?.type === "JSXExpressionContainer" ? node.value.expression : null;
        if (!val || val.type !== "Identifier") return;
        if (indexStack.includes(val.name)) {
          context.report({
            node,
            message: `Avoid using array index '${val.name}' as JSX key; use a stable item identifier.`,
          });
        }
      },
    };
  },
};
