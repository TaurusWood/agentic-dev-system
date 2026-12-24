import { collectTopLevelComponents } from "./react-component.mjs";

const UNWRAP_UTILITY_TYPES = new Set(["Readonly", "Partial", "Required", "PropsWithChildren"]);

function propertyKeyName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number")) {
    return String(node.value);
  }
  return null;
}

function indexTypeDeclarations(program) {
  const interfaces = new Map();
  const typeAliases = new Map();

  for (const rawStmt of program.body ?? []) {
    const stmt =
      rawStmt.type === "ExportNamedDeclaration" || rawStmt.type === "ExportDefaultDeclaration"
        ? rawStmt.declaration
        : rawStmt;
    if (!stmt) continue;
    if (stmt.type === "TSInterfaceDeclaration" && stmt.id?.name) {
      const list = interfaces.get(stmt.id.name) ?? [];
      list.push(stmt);
      interfaces.set(stmt.id.name, list);
    } else if (stmt.type === "TSTypeAliasDeclaration" && stmt.id?.name) {
      typeAliases.set(stmt.id.name, stmt);
    }
  }
  return { interfaces, typeAliases };
}

function collectPropsFromType(typeNode, decls, out, visited) {
  if (!typeNode || typeof typeNode !== "object") return;
  if (typeNode.type === "TSTypeLiteral") {
    for (const member of typeNode.members ?? []) {
      if (member.type === "TSPropertySignature" || member.type === "TSMethodSignature") {
        const key = propertyKeyName(member.key);
        if (key !== null) out.add(key);
      }
    }
    return;
  }
  if (typeNode.type === "TSIntersectionType") {
    for (const item of typeNode.types ?? []) {
      collectPropsFromType(item, decls, out, visited);
    }
    return;
  }
  if (typeNode.type === "TSParenthesizedType") {
    collectPropsFromType(typeNode.typeAnnotation, decls, out, visited);
    return;
  }
  if (typeNode.type === "TSTypeReference" && typeNode.typeName?.type === "Identifier") {
    const name = typeNode.typeName.name;
    const typeArgs = typeNode.typeArguments?.params ?? typeNode.typeParameters?.params ?? [];
    if (UNWRAP_UTILITY_TYPES.has(name)) {
      if (name === "PropsWithChildren") {
        out.add("children");
      }
      if (typeArgs.length > 0) {
        collectPropsFromType(typeArgs[0], decls, out, visited);
      }
      return;
    }
    if (visited.has(name)) return;
    visited.add(name);
    const ifaces = decls.interfaces.get(name);
    if (ifaces) {
      for (const iface of ifaces) {
        for (const heritage of iface.extends ?? []) {
          const expr = heritage.expression;
          if (expr?.type === "Identifier") {
            collectPropsFromType(
              {
                type: "TSTypeReference",
                typeName: expr,
                typeArguments: heritage.typeArguments ?? heritage.typeParameters,
              },
              decls,
              out,
              visited
            );
          }
        }
        for (const member of iface.body?.body ?? []) {
          if (member.type === "TSPropertySignature" || member.type === "TSMethodSignature") {
            const key = propertyKeyName(member.key);
            if (key !== null) out.add(key);
          }
        }
      }
      return;
    }
    const alias = decls.typeAliases.get(name);
    if (alias) {
      collectPropsFromType(alias.typeAnnotation, decls, out, visited);
    }
  }
}

function countComponentProps(fnNode, decls) {
  if (!fnNode || !Array.isArray(fnNode.params) || fnNode.params.length === 0) return 0;
  let param = fnNode.params[0];
  if (param.type === "AssignmentPattern") {
    param = param.left;
  }
  const typeNames = new Set();
  const typeAnnotation = param?.typeAnnotation?.typeAnnotation ?? null;
  if (typeAnnotation) {
    collectPropsFromType(typeAnnotation, decls, typeNames, new Set());
  }
  const typePropCount = typeNames.size;

  let patternPropCount = 0;
  if (param?.type === "ObjectPattern") {
    let hasRest = false;
    for (const prop of param.properties ?? []) {
      if (prop.type === "RestElement") {
        hasRest = true;
      } else {
        patternPropCount += 1;
      }
    }
    if (typePropCount === 0 && hasRest) {
      patternPropCount += 1;
    }
  }

  return Math.max(typePropCount, patternPropCount);
}

export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Limit the number of props accepted by a top-level React component.",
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
    const max = context.options[0]?.max ?? 8;
    const visitorKeys = context.sourceCode?.visitorKeys;
    return {
      Program(program) {
        const components = collectTopLevelComponents(program, visitorKeys);
        if (components.length === 0) return;
        const decls = indexTypeDeclarations(program);
        for (const comp of components) {
          const propCount = countComponentProps(comp.fnNode, decls);
          if (propCount > max) {
            context.report({
              node: comp.node,
              message: `Component '${comp.name}' accepts ${propCount} props; maximum allowed is ${max}.`,
            });
          }
        }
      },
    };
  },
};
