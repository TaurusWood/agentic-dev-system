import { readFile } from "node:fs/promises";
import path from "node:path";
import { extractModuleEdgesAndExports } from "../dependencies/check-dependencies.mjs";
import { HarnessError, toolError } from "../result.mjs";
import { captureSnapshot } from "../snapshot/capture.mjs";
import { buildRunReport, readToolMetadata } from "../snapshot/session.mjs";
import { collectTopLevelComponents } from "../structure/rules/react-component.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";

const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);
const STATE_CALL_NAMES = new Set(["useState", "atom"]);

/**
 * Parse a concise 1-page signature tree plan into file -> expected exports/props map.
 * Supports:
 *   src/mod/
 *   ├─ foo.ts
 *   │  └─ compute(a, b): Result
 *   └─ Bar.tsx :: Bar({ visible, onClose })
 */
export function parseSignaturePlan(planText) {
  const files = new Map(); // normalizedPath -> { exports: Map<name, { props: string[] | null }>, hasOwner: boolean }
  const dirStack = [];
  let currentFile = null;
  let currentFilePrefixLen = -1;

  for (const rawLine of planText.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith("#") || trimmedLine.startsWith("```")) continue;

    const annotationMatch = /\[([^\]]*)\]\s*$/.exec(rawLine);
    const hasOwnerAnnotation = Boolean(
      annotationMatch && /(?:^|[·|,;])\s*Owner\s*:\s*[^\s·|,;]/.test(annotationMatch[1])
    );
    const cleaned = rawLine.replace(/\[[^\]]*\]\s*$/, "").trimEnd();

    // Determine depth from leading tree characters
    const treeMatch = /^([│\s├└─]*)\s*(.+)$/.exec(cleaned);
    if (!treeMatch) continue;
    const prefix = treeMatch[1];
    const body = treeMatch[2].trim();
    const depth = Math.floor(prefix.length / 3);

    // Strip inline `::` declaration
    const [leftPart, rightPart] = body.split("::").map((s) => s.trim());

    if (leftPart.endsWith("/")) {
      const seg = leftPart.replace(/\/+$/, "");
      if (dirStack.length > depth) dirStack.length = depth;
      dirStack[depth] = seg;
      currentFile = null;
      currentFilePrefixLen = -1;
      continue;
    }

    if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(leftPart)) {
      if (dirStack.length > depth) dirStack.length = depth;
      const fullPath = [...dirStack.slice(0, depth).filter(Boolean), leftPart].join("/");
      const entry = files.get(fullPath) ?? { exports: new Map(), hasOwner: false };
      if (hasOwnerAnnotation) entry.hasOwner = true;
      files.set(fullPath, entry);
      currentFile = fullPath;
      currentFilePrefixLen = prefix.length;

      if (rightPart) {
        parseSymbolEntry(rightPart, entry.exports);
      }
      continue;
    }

    if (currentFile && /^[A-Za-z_$][\w$.]*\s*\(/.test(leftPart)) {
      const entry = files.get(currentFile);
      parseSymbolEntry(leftPart, entry.exports);
      if (hasOwnerAnnotation) entry.hasOwner = true;
      continue;
    }

    if (prefix.length <= currentFilePrefixLen) {
      currentFile = null;
      currentFilePrefixLen = -1;
    }
  }

  return files;
}

function parseSymbolEntry(expr, exportsMap) {
  const parts = expr.split("/").map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const match = /^([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\s*\(([^)]*)\)/.exec(part);
    if (!match) continue;
    const name = match[1];
    const argsStr = match[3].trim();
    let props = null;
    if (argsStr.startsWith("{") && argsStr.endsWith("}")) {
      props = argsStr
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().split(/[:=]/)[0].trim())
        .filter(Boolean)
        .sort();
    }
    exportsMap.set(name, { props });
  }
}

function extractActualFileStructure(text, ast, visitorKeys) {
  const exports = new Map();
  const components = collectTopLevelComponents(ast, visitorKeys);
  const compMap = new Map(components.map((c) => [c.name, c]));

  const readComponentProps = (comp) => {
    const param = comp?.fnNode?.params?.[0];
    if (!param) return null;
    const target = param.type === "AssignmentPattern" ? param.left : param;
    if (target?.type === "ObjectPattern") {
      return (target.properties ?? [])
        .filter((p) => p.type === "Property")
        .map((p) => p.key?.name ?? null)
        .filter(Boolean)
        .sort();
    }
    return null;
  };

  for (const rawStmt of ast.body ?? []) {
    if (rawStmt.type === "ExportNamedDeclaration") {
      const decl = rawStmt.declaration;
      if (decl?.id?.name) {
        const name = decl.id.name;
        exports.set(name, { props: compMap.has(name) ? readComponentProps(compMap.get(name)) : null });
      } else if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations ?? []) {
          if (d.id?.type === "Identifier") {
            const name = d.id.name;
            exports.set(name, { props: compMap.has(name) ? readComponentProps(compMap.get(name)) : null });
          }
        }
      }
      for (const spec of rawStmt.specifiers ?? []) {
        const name = spec.exported?.name ?? spec.exported?.value;
        if (name) exports.set(name, { props: null });
      }
    } else if (rawStmt.type === "ExportDefaultDeclaration") {
      const name = rawStmt.declaration?.id?.name ?? "default";
      exports.set(name, { props: compMap.has(name) ? readComponentProps(compMap.get(name)) : null });
    }
  }

  const stateCalls = [];
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      STATE_CALL_NAMES.has(node.callee.name)
    ) {
      stateCalls.push(node.callee.name);
    }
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

  const edges = extractModuleEdgesAndExports(ast, visitorKeys);
  return { exports, stateCalls: [...new Set(stateCalls)].sort(), imports: edges.imports.map((i) => i.source) };
}

export async function runDiffPlan(options, { packageRoot = path.resolve(new URL("../..", import.meta.url).pathname) } = {}) {
  const tool = await readToolMetadata(packageRoot);
  if (typeof options.planPath !== "string" || !options.planPath.trim()) {
    return buildRunReport({
      diagnostics: [toolError("INVALID_ARGUMENT", "diff-plan requires a planPath")],
      snapshot: null,
      tool,
      checks: [],
    });
  }

  let planText;
  try {
    planText = await readFile(path.resolve(options.repoRoot, options.planPath), "utf8");
  } catch (error) {
    return buildRunReport({
      diagnostics: [toolError("INVALID_ARGUMENT", `cannot read plan file ${options.planPath}: ${error.message}`)],
      snapshot: null,
      tool,
      checks: [],
    });
  }

  const plannedFiles = parseSignaturePlan(planText);
  if (plannedFiles.size === 0) {
    return buildRunReport({
      diagnostics: [
        toolError(
          "INVALID_ARGUMENT",
          `plan file '${options.planPath}' contains no recognizable planned source files; expected at least one file entry (e.g. 'src/mod/foo.ts' or '└─ Card.tsx :: Card({ title })').`
        ),
      ],
      snapshot: null,
      tool,
      checks: [],
    });
  }

  let ctx;
  try {
    ctx = await captureSnapshot({
      repoRoot: options.repoRoot,
      target: options.target ?? "worktree",
      base: options.base ?? null,
    });
    const deviations = [];

    for (const [relPath, expected] of plannedFiles.entries()) {
      const bytes = await ctx.readAfter(relPath);
      if (bytes === null) {
        deviations.push({
          kind: "violation",
          code: "RULE_VIOLATION",
          rule: "diff-plan/missing-file",
          message: `Planned file '${relPath}' is missing from snapshot.`,
          path: relPath,
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          scope: null,
          metric: null,
        });
        continue;
      }

      const text = decodeUtf8Strict(bytes, relPath);
      const parsed = parseAndLintWithEslint(relPath, text, { plugins: {}, rules: {}, targetNodeTypes: null });
      if (parsed.syntaxError) {
        deviations.push({
          kind: "tool-error",
          code: "SYNTAX_ERROR",
          rule: null,
          message: parsed.syntaxError.message,
          path: relPath,
          range: parsed.syntaxError.range,
          scope: null,
          metric: null,
        });
        continue;
      }

      const actual = extractActualFileStructure(text, parsed.ast, parsed.visitorKeys);
      for (const [symName, symPlan] of expected.exports.entries()) {
        if (!actual.exports.has(symName)) {
          deviations.push({
            kind: "violation",
            code: "RULE_VIOLATION",
            rule: "diff-plan/missing-export",
            message: `Planned export '${symName}' is missing in '${relPath}'.`,
            path: relPath,
            range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
            scope: null,
            metric: null,
          });
          continue;
        }
        const actualProps = actual.exports.get(symName).props;
        if (symPlan.props && actualProps) {
          const expectedKey = symPlan.props.join(",");
          const actualKey = actualProps.join(",");
          if (expectedKey !== actualKey) {
            deviations.push({
              kind: "violation",
              code: "RULE_VIOLATION",
              rule: "diff-plan/props-mismatch",
              message: `Component '${symName}' props mismatch in '${relPath}': planned {${expectedKey}}, actual {${actualKey}}.`,
              path: relPath,
              range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
              scope: null,
              metric: null,
            });
          }
        }
      }

      for (const actualName of actual.exports.keys()) {
        if (expected.exports.size > 0 && !expected.exports.has(actualName)) {
          deviations.push({
            kind: "violation",
            code: "RULE_VIOLATION",
            rule: "diff-plan/undeclared-export",
            message: `Undeclared export '${actualName}' in '${relPath}' deviates from signature plan.`,
            path: relPath,
            range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
            scope: null,
            metric: null,
          });
        }
      }

      if (actual.stateCalls.length > 0 && !expected.hasOwner) {
        deviations.push({
          kind: "violation",
          code: "RULE_VIOLATION",
          rule: "diff-plan/undeclared-state",
          message: `Undeclared state storage (${actual.stateCalls.join(", ")}) in '${relPath}'.`,
          path: relPath,
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          scope: null,
          metric: null,
        });
      }
    }

    await ctx.recheck();

    return buildRunReport({
      diagnostics: deviations,
      snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash: null },
      tool,
      checks: [
        {
          id: "diff-plan",
          outcome: deviations.some((d) => d.kind === "tool-error")
            ? "tool-error"
            : deviations.length > 0
              ? "violation"
              : "pass",
          diagnostics: deviations,
          baselineHits: [],
          scopes: [],
          executions: [],
          filesExamined: plannedFiles.size,
        },
      ],
    });
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "UNEXPECTED_ERROR";
    return buildRunReport({
      diagnostics: [toolError(code, String(error?.message || error))],
      snapshot: null,
      tool,
      checks: [],
    });
  } finally {
    if (ctx) await ctx.cleanup().catch(() => {});
  }
}
