import { collectTopLevelComponents } from "./react-component.mjs";

export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Require at most one top-level React component per file.",
    },
    schema: [],
  },
  create(context) {
    const visitorKeys = context.sourceCode?.visitorKeys;
    return {
      Program(program) {
        const components = collectTopLevelComponents(program, visitorKeys);
        if (components.length <= 1) return;
        const first = components[0].name;
        const count = components.length;
        for (let i = 1; i < components.length; i += 1) {
          const comp = components[i];
          context.report({
            node: comp.node,
            message: `File defines ${count} React components (first: '${first}', extra: '${comp.name}'); keep at most one React component per file.`,
          });
        }
      },
    };
  },
};
