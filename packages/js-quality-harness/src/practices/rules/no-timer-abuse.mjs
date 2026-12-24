const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);
const EFFECT_HOOKS = new Set(["useEffect", "useLayoutEffect"]);

function callName(node) {
  if (!node || node.type !== "CallExpression") return null;
  const callee = node.callee;
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier") {
    return callee.property.name;
  }
  return null;
}

function collectNodes(root, visitorKeys, predicate) {
  const hits = [];
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (predicate(node)) hits.push(node);
    const keys = visitorKeys?.[node.type] ?? Object.keys(node);
    for (const key of keys) {
      if (SKIP_KEYS.has(key)) continue;
      const child = node[key];
      if (!child) continue;
      if (Array.isArray(child)) {
        for (let i = child.length - 1; i >= 0; i -= 1) {
          if (child[i] && typeof child[i].type === "string") stack.push(child[i]);
        }
      } else if (typeof child === "object" && typeof child.type === "string") {
        stack.push(child);
      }
    }
  }
  return hits;
}

function isTimingHackCall(node) {
  const callee = node.callee;
  if (callee?.type === "Identifier") {
    return /^set[A-Z]/.test(callee.name) || callee.name === "refetch";
  }
  if (callee?.type === "MemberExpression" && !callee.computed && callee.property?.type === "Identifier") {
    if (callee.object?.type === "Identifier" && callee.object.name === "form") return true;
    return callee.property.name === "refetch";
  }
  return false;
}

function isEffectCall(node) {
  if (!node || node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee?.type === "Identifier" && EFFECT_HOOKS.has(callee.name)) return true;
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "React" &&
    callee.property?.type === "Identifier" &&
    EFFECT_HOOKS.has(callee.property.name)
  );
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow setTimeout timing hacks for state/form/refetch updates and require cleanup for timers/listeners in effects.",
    },
    schema: [],
  },
  create(context) {
    const visitorKeys = context.sourceCode?.visitorKeys;
    return {
      CallExpression(node) {
        const name = callName(node);
        // 1. setTimeout(..., 0 or small hardcoded delay) calling setState/form.*/refetch
        if (name === "setTimeout" && node.arguments.length >= 1) {
          const callback = node.arguments[0];
          const delayArg = node.arguments[1];
          const isHardcodedDelay =
            delayArg === undefined ||
            (delayArg.type === "Literal" && typeof delayArg.value === "number");
          if (
            isHardcodedDelay &&
            (callback.type === "ArrowFunctionExpression" || callback.type === "FunctionExpression")
          ) {
            const badCalls = collectNodes(callback.body, visitorKeys, (n) => n.type === "CallExpression" && isTimingHackCall(n));
            if (badCalls.length > 0) {
              context.report({
                node,
                message: "Avoid using setTimeout with hardcoded delay to coordinate state, form, or refetch updates.",
              });
            }
          }
        }

        // 2. Effect timers/listeners must return matching cleanup
        if (isEffectCall(node) && node.arguments.length >= 1) {
          const callback = node.arguments[0];
          if (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression") return;
          if (!callback.body || callback.body.type !== "BlockStatement") return;

          const bodyCalls = collectNodes(callback.body, visitorKeys, (n) => n.type === "CallExpression");
          const hasSetTimeout = bodyCalls.some((c) => callName(c) === "setTimeout");
          const hasSetInterval = bodyCalls.some((c) => callName(c) === "setInterval");
          const hasAddListener = bodyCalls.some((c) => callName(c) === "addEventListener");
          if (!hasSetTimeout && !hasSetInterval && !hasAddListener) return;

          const returns = collectNodes(callback.body, visitorKeys, (n) => n.type === "ReturnStatement" && n.argument);
          const cleanupCalls = returns.flatMap((r) => collectNodes(r.argument, visitorKeys, (n) => n.type === "CallExpression"));
          const cleanupNames = new Set(cleanupCalls.map((c) => callName(c)));

          if (hasSetTimeout && !cleanupNames.has("clearTimeout")) {
            context.report({
              node,
              message: "Effect starts setTimeout without returning a clearTimeout cleanup function.",
            });
          }
          if (hasSetInterval && !cleanupNames.has("clearInterval")) {
            context.report({
              node,
              message: "Effect starts setInterval without returning a clearInterval cleanup function.",
            });
          }
          if (hasAddListener && !cleanupNames.has("removeEventListener")) {
            context.report({
              node,
              message: "Effect calls addEventListener without returning a removeEventListener cleanup function.",
            });
          }
        }
      },
    };
  },
};
