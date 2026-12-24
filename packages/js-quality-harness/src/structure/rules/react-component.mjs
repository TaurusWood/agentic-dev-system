const PASCAL_COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/;
const HOOK_NAME_RE = /^use[A-Z]/;

const FUNCTION_NODES = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const WRAPPER_EXPRESSION_TYPES = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSNonNullExpression",
  "ParenthesizedExpression",
]);

const REACT_COMPONENT_WRAPPERS = new Set(["memo", "forwardRef"]);

export function isPascalCaseComponentName(name) {
  return typeof name === "string" && PASCAL_COMPONENT_NAME_RE.test(name);
}

export function isHookName(name) {
  return typeof name === "string" && HOOK_NAME_RE.test(name);
}

function isReactWrapperCall(node) {
  if (!node || node.type !== "CallExpression") return false;
  const callee = node.callee;
  if (callee?.type === "Identifier" && REACT_COMPONENT_WRAPPERS.has(callee.name)) {
    return true;
  }
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "React" &&
    callee.property?.type === "Identifier" &&
    REACT_COMPONENT_WRAPPERS.has(callee.property.name)
  );
}

export function unwrapComponentInit(node) {
  let current = node;
  while (current) {
    if (WRAPPER_EXPRESSION_TYPES.has(current.type)) {
      current = current.expression;
      continue;
    }
    if (isReactWrapperCall(current) && current.arguments.length > 0) {
      current = current.arguments[0];
      continue;
    }
    break;
  }
  if (current && (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression")) {
    return current;
  }
  return null;
}

function isCreateElementCall(node) {
  if (!node || node.type !== "CallExpression") return false;
  const callee = node.callee;
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object?.type === "Identifier" &&
    callee.object.name === "React" &&
    callee.property?.type === "Identifier" &&
    callee.property.name === "createElement"
  );
}

function expressionContainsJsx(root, visitorKeys) {
  if (!root || typeof root !== "object") return false;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node.type === "JSXElement" || node.type === "JSXFragment" || isCreateElementCall(node)) {
      return true;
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
  return false;
}

export function functionReturnsJsx(fnNode, visitorKeys) {
  if (!fnNode || !fnNode.body) return false;
  if (fnNode.type === "ArrowFunctionExpression" && fnNode.body.type !== "BlockStatement") {
    return expressionContainsJsx(fnNode.body, visitorKeys);
  }
  const stack = [fnNode.body];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node !== fnNode.body && FUNCTION_NODES.has(node.type)) {
      continue;
    }
    if (node.type === "ReturnStatement") {
      if (node.argument && expressionContainsJsx(node.argument, visitorKeys)) {
        return true;
      }
      continue;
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
  return false;
}

function isReactClassComponent(classNode) {
  const sc = classNode?.superClass;
  if (!sc) return false;
  if (sc.type === "Identifier" && (sc.name === "Component" || sc.name === "PureComponent")) {
    return true;
  }
  return (
    sc.type === "MemberExpression" &&
    !sc.computed &&
    sc.object?.type === "Identifier" &&
    sc.object.name === "React" &&
    sc.property?.type === "Identifier" &&
    (sc.property.name === "Component" || sc.property.name === "PureComponent")
  );
}

export function collectTopLevelComponents(program, visitorKeys) {
  const components = [];
  for (const rawStmt of program.body ?? []) {
    const isDefaultExport = rawStmt.type === "ExportDefaultDeclaration";
    const stmt =
      rawStmt.type === "ExportNamedDeclaration" || isDefaultExport
        ? rawStmt.declaration
        : rawStmt;
    if (!stmt) continue;

    if (stmt.type === "FunctionDeclaration") {
      const name = stmt.id?.name ?? (isDefaultExport ? "default" : null);
      if (!name) continue;
      if ((isPascalCaseComponentName(name) || isDefaultExport) && functionReturnsJsx(stmt, visitorKeys)) {
        components.push({
          name,
          node: stmt,
          fnNode: stmt,
          declarationNode: rawStmt,
        });
      }
      continue;
    }

    if (stmt.type === "VariableDeclaration") {
      for (const declarator of stmt.declarations ?? []) {
        if (declarator.id?.type !== "Identifier") continue;
        const name = declarator.id.name;
        if (!isPascalCaseComponentName(name)) continue;
        const fnNode = unwrapComponentInit(declarator.init);
        if (fnNode && functionReturnsJsx(fnNode, visitorKeys)) {
          components.push({
            name,
            node: declarator,
            fnNode,
            declarationNode: rawStmt,
          });
        }
      }
      continue;
    }

    if (stmt.type === "ClassDeclaration" && isReactClassComponent(stmt)) {
      const name = stmt.id?.name ?? (isDefaultExport ? "default" : null);
      if (!name) continue;
      if (isPascalCaseComponentName(name) || isDefaultExport) {
        components.push({
          name,
          node: stmt,
          fnNode: null,
          declarationNode: rawStmt,
        });
      }
    }
  }
  return components;
}

export function collectTopLevelHooks(program) {
  const hooks = [];
  for (const rawStmt of program.body ?? []) {
    const stmt =
      rawStmt.type === "ExportNamedDeclaration" || rawStmt.type === "ExportDefaultDeclaration"
        ? rawStmt.declaration
        : rawStmt;
    if (!stmt) continue;

    if (stmt.type === "FunctionDeclaration" && stmt.id?.name && isHookName(stmt.id.name)) {
      hooks.push({ name: stmt.id.name, node: stmt, fnNode: stmt });
      continue;
    }
    if (stmt.type === "VariableDeclaration") {
      for (const declarator of stmt.declarations ?? []) {
        if (declarator.id?.type !== "Identifier") continue;
        const name = declarator.id.name;
        if (!isHookName(name)) continue;
        const fnNode = unwrapComponentInit(declarator.init);
        if (fnNode) {
          hooks.push({ name, node: declarator, fnNode });
        }
      }
    }
  }
  return hooks;
}
