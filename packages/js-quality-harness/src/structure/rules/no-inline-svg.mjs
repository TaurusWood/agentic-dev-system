export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow inline <svg> elements in business TSX files.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name?.type === "JSXIdentifier" && node.name.name === "svg") {
          context.report({
            node,
            message: "Inline <svg> is disallowed in business TSX; extract icons into a dedicated icon module.",
          });
        }
      },
    };
  },
};
