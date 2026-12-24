const TEST_ROOT_NAMES = new Set(["it", "test", "describe"]);

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow .skip, .only, and empty .todo in test files.",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee?.type !== "MemberExpression" ||
          callee.computed ||
          callee.object?.type !== "Identifier" ||
          !TEST_ROOT_NAMES.has(callee.object.name) ||
          callee.property?.type !== "Identifier"
        ) {
          return;
        }
        const prop = callee.property.name;
        if (prop === "skip" || prop === "only") {
          context.report({
            node,
            message: `Test modifier '${callee.object.name}.${prop}' is disallowed.`,
          });
        } else if (prop === "todo" && node.arguments.length <= 1) {
          context.report({
            node,
            message: `Empty '${callee.object.name}.todo' placeholder is disallowed.`,
          });
        }
      },
    };
  },
};
