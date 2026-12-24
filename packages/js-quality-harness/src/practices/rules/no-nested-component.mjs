import {
  collectTopLevelComponents,
  functionReturnsJsx,
  isPascalCaseComponentName,
  unwrapComponentInit,
} from "../../structure/rules/react-component.mjs";

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow defining nested React components inside another React component.",
    },
    schema: [],
  },
  create(context) {
    const visitorKeys = context.sourceCode?.visitorKeys;
    return {
      Program(program) {
        const components = collectTopLevelComponents(program, visitorKeys);
        for (const comp of components) {
          if (!comp.fnNode?.body) continue;
          const stack = [comp.fnNode.body];
          while (stack.length > 0) {
            const node = stack.pop();
            if (!node || typeof node !== "object") continue;

            if (node !== comp.fnNode && node !== comp.fnNode.body) {
              if (
                node.type === "FunctionDeclaration" &&
                isPascalCaseComponentName(node.id?.name) &&
                functionReturnsJsx(node, visitorKeys)
              ) {
                context.report({
                  node,
                  message: `Nested component '${node.id.name}' inside '${comp.name}' causes remounting on every render; hoist it to module scope.`,
                });
                continue;
              }
              if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && isPascalCaseComponentName(node.id.name)) {
                const fn = unwrapComponentInit(node.init);
                if (fn && functionReturnsJsx(fn, visitorKeys)) {
                  context.report({
                    node,
                    message: `Nested component '${node.id.name}' inside '${comp.name}' causes remounting on every render; hoist it to module scope.`,
                  });
                  continue;
                }
              }
            }

            if (node !== comp.fnNode.body && FUNCTION_NODES.has(node.type)) {
              continue;
            }

            const keys = visitorKeys?.[node.type] ?? Object.keys(node);
            for (const key of keys) {
              if (SKIP_KEYS.has(key)) continue;
              const child = node[key];
              if (!child) continue;
              if (Array.isArray(child)) {
                for (let i = child.length - 1; i >= 0; i -= 1) {
                  if (child[i] && typeof child[i].type === "string") {
                    stack.push(child[i]);
                  }
                }
              } else if (typeof child === "object" && typeof child.type === "string") {
                stack.push(child);
              }
            }
          }
        }
      },
    };
  },
};
