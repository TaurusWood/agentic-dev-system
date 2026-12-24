import { collectTopLevelComponents, collectTopLevelHooks } from "./react-component.mjs";

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function isUseStateCall(node) {
  if (!node || node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee?.type === "Identifier" && callee.name === "useState") {
    return true;
  }
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "React" &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "useState"
  );
}

function countUseStateCalls(fnNode, visitorKeys) {
  if (!fnNode?.body) return 0;
  let count = 0;
  const stack = [fnNode.body];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node !== fnNode.body && FUNCTION_NODES.has(node.type)) {
      continue;
    }
    if (isUseStateCall(node)) {
      count += 1;
    }
    const keys = visitorKeys?.[node.type] ?? Object.keys(node);
    for (const key of keys) {
      if (key === "parent" || key === "loc" || key === "range" || key === "tokens" || key === "comments") continue;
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
  return count;
}

export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Limit the number of useState calls inside a React component or custom hook.",
    },
    schema: [
      {
        type: "object",
        properties: {
          max: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const max = context.options[0]?.max ?? 3;
    const visitorKeys = context.sourceCode?.visitorKeys;
    return {
      Program(program) {
        const seen = new Set();
        const targets = [
          ...collectTopLevelComponents(program, visitorKeys),
          ...collectTopLevelHooks(program),
        ];
        for (const target of targets) {
          if (!target.fnNode || seen.has(target.fnNode)) continue;
          seen.add(target.fnNode);
          const count = countUseStateCalls(target.fnNode, visitorKeys);
          if (count > max) {
            context.report({
              node: target.node,
              message: `Component/Hook '${target.name}' calls useState ${count} times; maximum allowed is ${max}.`,
            });
          }
        }
      },
    };
  },
};
