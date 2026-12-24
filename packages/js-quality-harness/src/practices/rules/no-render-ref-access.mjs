import { collectTopLevelComponents, collectTopLevelHooks } from "../../structure/rules/react-component.mjs";

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

function isUseRefCall(node) {
  if (!node || node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee?.type === "Identifier" && callee.name === "useRef") return true;
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "React" &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "useRef"
  );
}

function isValidRefName(name) {
  return name === "ref" || (name.endsWith("Ref") && name.length > 3);
}

function isCurrentMember(node) {
  return (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property?.type === "Identifier" &&
    node.property.name === "current"
  );
}

function isNullLiteral(node) {
  return node?.type === "Literal" && node.value === null;
}

function isLazyInitIfStatement(node) {
  if (!node || node.type !== "IfStatement") return false;
  const test = node.test;
  if (
    test?.type !== "BinaryExpression" ||
    (test.operator !== "===" && test.operator !== "==")
  ) {
    return false;
  }
  const refMember = isCurrentMember(test.left) && isNullLiteral(test.right)
    ? test.left
    : isCurrentMember(test.right) && isNullLiteral(test.left)
      ? test.right
      : null;
  if (!refMember || refMember.object?.type !== "Identifier") return false;
  const refName = refMember.object.name;

  // Ensure consequent only assigns to the same refName.current (single deterministic lazy init).
  const body = node.consequent?.type === "BlockStatement" ? node.consequent.body : [node.consequent];
  if (!body || body.length === 0) return false;
  return body.some(
    (stmt) =>
      stmt?.type === "ExpressionStatement" &&
      stmt.expression?.type === "AssignmentExpression" &&
      isCurrentMember(stmt.expression.left) &&
      stmt.expression.left.object?.type === "Identifier" &&
      stmt.expression.left.object.name === refName
  );
}

function isNegatedFlagGuardIf(node, booleanRefNames) {
  if (!node || node.type !== "IfStatement") return false;
  const test = node.test;
  if (
    test?.type === "UnaryExpression" &&
    test.operator === "!" &&
    isCurrentMember(test.argument) &&
    test.argument.object?.type === "Identifier" &&
    booleanRefNames.has(test.argument.object.name)
  ) {
    return true;
  }
  return false;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Enforce ref naming, block render-time ref.current access (except lazy null init), and block boolean mount-flag refs.",
    },
    schema: [],
  },
  create(context) {
    const visitorKeys = context.sourceCode?.visitorKeys;
    return {
      Program(program) {
        const seen = new Set();
        const targets = [
          ...collectTopLevelComponents(program, visitorKeys),
          ...collectTopLevelHooks(program),
        ];

        for (const target of targets) {
          if (!target.fnNode?.body || seen.has(target.fnNode)) continue;
          seen.add(target.fnNode);

          const refNames = new Set();
          const booleanRefNames = new Set();

          // Pass 1: gather useRef bindings in target's own scope.
          const gather = [target.fnNode.body];
          while (gather.length > 0) {
            const node = gather.pop();
            if (!node || typeof node !== "object") continue;
            if (node !== target.fnNode.body && FUNCTION_NODES.has(node.type)) continue;
            if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && isUseRefCall(node.init)) {
              const name = node.id.name;
              refNames.add(name);
              if (!isValidRefName(name)) {
                context.report({
                  node: node.id,
                  message: `useRef variable '${name}' must be named 'ref' or end with 'Ref'.`,
                });
              }
              const firstArg = node.init.arguments?.[0];
              if (firstArg?.type === "Literal" && typeof firstArg.value === "boolean") {
                booleanRefNames.add(name);
              }
            }
            const keys = visitorKeys?.[node.type] ?? Object.keys(node);
            for (const key of keys) {
              if (SKIP_KEYS.has(key)) continue;
              const child = node[key];
              if (!child) continue;
              if (Array.isArray(child)) {
                for (let i = child.length - 1; i >= 0; i -= 1) {
                  if (child[i] && typeof child[i].type === "string") gather.push(child[i]);
                }
              } else if (typeof child === "object" && typeof child.type === "string") {
                gather.push(child);
              }
            }
          }

          if (refNames.size === 0) continue;

          // Pass 2: check render-time ref.current access (skip nested callbacks like effects/handlers).
          const walk = (node, insideLazyIf) => {
            if (!node || typeof node !== "object") return;
            if (node !== target.fnNode.body && FUNCTION_NODES.has(node.type)) {
              // Also catch `if (!flagRef.current)` mount-bypass inside effects.
              if (booleanRefNames.size > 0) {
                const effStack = [node.body];
                while (effStack.length > 0) {
                  const en = effStack.pop();
                  if (!en || typeof en !== "object") continue;
                  if (isNegatedFlagGuardIf(en, booleanRefNames)) {
                    context.report({
                      node: en.test,
                      message: "Avoid boolean useRef guard flags (e.g. if (!flagRef.current)) to simulate single mount execution.",
                    });
                  }
                  const ekeys = visitorKeys?.[en.type] ?? Object.keys(en);
                  for (const key of ekeys) {
                    if (SKIP_KEYS.has(key)) continue;
                    const child = en[key];
                    if (!child) continue;
                    if (Array.isArray(child)) {
                      for (let i = child.length - 1; i >= 0; i -= 1) {
                        if (child[i] && typeof child[i].type === "string") effStack.push(child[i]);
                      }
                    } else if (typeof child === "object" && typeof child.type === "string") {
                      effStack.push(child);
                    }
                  }
                }
              }
              return;
            }

            if (isNegatedFlagGuardIf(node, booleanRefNames)) {
              context.report({
                node: node.test,
                message: "Avoid boolean useRef guard flags (e.g. if (!flagRef.current)) to simulate single mount execution.",
              });
              return;
            }

            if (isLazyInitIfStatement(node)) {
              if (node.alternate) walk(node.alternate, false);
              return;
            }

            if (isCurrentMember(node) && !insideLazyIf && node.object?.type === "Identifier" && refNames.has(node.object.name)) {
              context.report({
                node,
                message: `Avoid reading or writing '${node.object.name}.current' during render (only deterministic 'if (${node.object.name}.current === null)' lazy init is allowed).`,
              });
              return;
            }

            const keys = visitorKeys?.[node.type] ?? Object.keys(node);
            for (const key of keys) {
              if (SKIP_KEYS.has(key)) continue;
              const child = node[key];
              if (!child) continue;
              if (Array.isArray(child)) {
                for (const item of child) {
                  if (item && typeof item.type === "string") walk(item, insideLazyIf);
                }
              } else if (typeof child === "object" && typeof child.type === "string") {
                walk(child, insideLazyIf);
              }
            }
          };

          walk(target.fnNode.body, false);
        }
      },
    };
  },
};
