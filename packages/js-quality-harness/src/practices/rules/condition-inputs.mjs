const BUILTIN_GLOBAL_IDENTIFIERS = new Set([
  "undefined",
  "NaN",
  "Infinity",
  "true",
  "false",
  "null",
  "Math",
  "Number",
  "String",
  "Boolean",
  "Object",
  "Array",
  "JSON",
  "Date",
  "RegExp",
  "Map",
  "Set",
  "Error",
  "console",
  "process",
  "window",
  "document",
  "globalThis",
]);

const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

function memberRootName(node) {
  let current = node;
  let pathParts = [];
  while (current && current.type === "MemberExpression" && !current.computed && current.property?.type === "Identifier") {
    pathParts.unshift(current.property.name);
    current = current.object;
  }
  if (current?.type === "Identifier") {
    if (BUILTIN_GLOBAL_IDENTIFIERS.has(current.name)) return null;
    if (pathParts.length > 0 && pathParts.length <= 2) {
      return `${current.name}.${pathParts.join(".")}`;
    }
    return current.name;
  }
  return null;
}

function collectConditionInputs(testNode, visitorKeys) {
  const inputs = new Set();
  const stack = [{ node: testNode, parent: null, key: null }];
  while (stack.length > 0) {
    const { node, parent, key } = stack.pop();
    if (!node || typeof node !== "object") continue;

    if (
      parent?.type === "MemberExpression" &&
      key === "property" &&
      !parent.computed
    ) {
      continue;
    }
    if (parent?.type === "CallExpression" && key === "callee") {
      if (node.type === "MemberExpression" && node.object) {
        stack.push({ node: node.object, parent: node, key: "object" });
      }
      continue;
    }

    if (node.type === "MemberExpression") {
      const name = memberRootName(node);
      if (name) {
        inputs.add(name);
        continue;
      }
    }
    if (node.type === "Identifier") {
      if (!BUILTIN_GLOBAL_IDENTIFIERS.has(node.name)) {
        inputs.add(node.name);
      }
      continue;
    }
    if (
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionDeclaration"
    ) {
      continue;
    }

    const keys = visitorKeys?.[node.type] ?? Object.keys(node);
    for (const childKey of keys) {
      if (SKIP_KEYS.has(childKey)) continue;
      const child = node[childKey];
      if (!child) continue;
      if (Array.isArray(child)) {
        for (let i = child.length - 1; i >= 0; i -= 1) {
          if (child[i] && typeof child[i].type === "string") {
            stack.push({ node: child[i], parent: node, key: childKey });
          }
        }
      } else if (typeof child === "object" && typeof child.type === "string") {
        stack.push({ node: child, parent: node, key: childKey });
      }
    }
  }
  return inputs;
}

export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Limit distinct input variables referenced inside a single condition expression.",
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
    const max = context.options[0]?.max ?? 4;
    const visitorKeys = context.sourceCode?.visitorKeys;

    function check(testNode, reportNode) {
      if (!testNode) return;
      const inputs = collectConditionInputs(testNode, visitorKeys);
      if (inputs.size > max) {
        context.report({
          node: reportNode,
          message: `Condition references ${inputs.size} distinct inputs (${[...inputs].sort().join(", ")}); maximum allowed is ${max}.`,
        });
      }
    }

    return {
      IfStatement(node) {
        check(node.test, node.test);
      },
      WhileStatement(node) {
        check(node.test, node.test);
      },
      DoWhileStatement(node) {
        check(node.test, node.test);
      },
      ForStatement(node) {
        check(node.test, node.test);
      },
      ConditionalExpression(node) {
        check(node.test, node.test);
      },
    };
  },
};
