import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  extractModuleEdgesAndExports,
  loadTsconfigPathAliases,
  resolveModuleSpecifier,
} from "../dependencies/check-dependencies.mjs";
import { HarnessError, toolError } from "../result.mjs";
import { captureSnapshot } from "../snapshot/capture.mjs";
import { buildRunReport, readToolMetadata } from "../snapshot/session.mjs";
import { collectTopLevelComponents } from "../structure/rules/react-component.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";

const JS_TS_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const RULE_TEST_RE = /\.rule\.test\.(ts|tsx|js|jsx|mjs|cjs)$/i;
const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

function matchesAnyPattern(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return !matchesEslintGlobs(relPath, [() => true], patterns);
}

function sliceText(text, node) {
  if (!node?.range) return "";
  return text.slice(node.range[0], node.range[1]).replace(/\s+/g, " ").trim();
}

function extractParamList(text, fnNode) {
  if (!fnNode?.params) return "()";
  const parts = fnNode.params.map((p) => sliceText(text, p));
  return `(${parts.join(", ")})`;
}

function extractReturnType(text, fnNode) {
  if (!fnNode?.returnType) return "";
  return sliceText(text, fnNode.returnType);
}

function extractExportsMeta(text, ast, visitorKeys) {
  const exports = [];
  const components = collectTopLevelComponents(ast, visitorKeys);
  const compNames = new Set(components.map((c) => c.name));

  for (const rawStmt of ast.body ?? []) {
    if (rawStmt.type === "ExportNamedDeclaration") {
      const decl = rawStmt.declaration;
      if (decl?.type === "FunctionDeclaration" && decl.id?.name) {
        const ret = extractReturnType(text, decl);
        const kind = compNames.has(decl.id.name) ? "component" : "function";
        exports.push({
          name: decl.id.name,
          kind,
          signature: `${decl.id.name}${extractParamList(text, decl)}${ret ? ret : ""}`,
        });
      } else if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations ?? []) {
          if (d.id?.type !== "Identifier") continue;
          const name = d.id.name;
          const init = d.init;
          if (init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")) {
            const ret = extractReturnType(text, init);
            exports.push({
              name,
              kind: compNames.has(name) ? "component" : "function",
              signature: `${name}${extractParamList(text, init)}${ret ? ret : ""}`,
            });
          } else {
            const typeAnn = d.id.typeAnnotation ? sliceText(text, d.id.typeAnnotation) : "";
            exports.push({ name, kind: "const", signature: `${name}${typeAnn}` });
          }
        }
      } else if (decl?.type === "TSInterfaceDeclaration" && decl.id?.name) {
        exports.push({ name: decl.id.name, kind: "interface", signature: `interface ${decl.id.name}` });
      } else if (decl?.type === "TSTypeAliasDeclaration" && decl.id?.name) {
        exports.push({ name: decl.id.name, kind: "type", signature: `type ${decl.id.name}` });
      } else if (decl?.type === "ClassDeclaration" && decl.id?.name) {
        exports.push({ name: decl.id.name, kind: compNames.has(decl.id.name) ? "component" : "class", signature: `class ${decl.id.name}` });
      }
      for (const spec of rawStmt.specifiers ?? []) {
        const name = spec.exported?.name ?? spec.exported?.value;
        if (name) {
          exports.push({ name, kind: "re-export", signature: name });
        }
      }
    } else if (rawStmt.type === "ExportDefaultDeclaration") {
      const decl = rawStmt.declaration;
      const name = decl?.id?.name ?? "default";
      exports.push({ name, kind: compNames.has(name) ? "component" : "default", signature: `default ${name}` });
    }
  }
  return exports;
}

function extractRenderedJsxNames(ast, visitorKeys) {
  const names = new Set();
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node.type === "JSXOpeningElement" && node.name?.type === "JSXIdentifier") {
      const tag = node.name.name;
      if (/^[A-Z]/.test(tag)) names.add(tag);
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
  return [...names].sort();
}

function extractRuleTestTitles(ast, visitorKeys) {
  const titles = [];
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (node.type === "CallExpression" && node.arguments.length >= 1) {
      const callee = node.callee;
      const name =
        callee?.type === "Identifier" ? callee.name :
        callee?.type === "MemberExpression" && !callee.computed && callee.object?.type === "Identifier" ? callee.object.name :
        null;
      if ((name === "describe" || name === "it" || name === "test") && node.arguments[0]?.type === "Literal" && typeof node.arguments[0].value === "string") {
        titles.push({
          kind: name,
          title: node.arguments[0].value,
          line: node.loc?.start.line ?? 1,
        });
      }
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
  titles.sort((a, b) => a.line - b.line);
  return titles;
}

export async function buildModuleIndex(options, { packageRoot = path.resolve(new URL("../..", import.meta.url).pathname) } = {}) {
  const tool = await readToolMetadata(packageRoot);
  const domain = typeof options.domain === "string" && options.domain.trim() ? options.domain.trim() : "module";
  const targetDir = typeof options.scope === "string" && options.scope.trim() ? options.scope.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "") : "src";
  const outputPath = typeof options.output === "string" && options.output.trim()
    ? options.output.trim().replaceAll("\\", "/").replace(/^\.\//, "")
    : `.harness/cache/${domain}.index.md`;
  const checkOnly = options.check === true;
  const shouldWrite = options.write === true;

  let ctx;
  try {
    ctx = await captureSnapshot({
      repoRoot: options.repoRoot,
      target: options.target ?? "worktree",
      base: options.base ?? null,
    });
    const fileSet = new Set(ctx.afterFiles.map((f) => f.path));
    const aliases = await loadTsconfigPathAliases(ctx);

    const modules = new Map();
    const ruleTestAnchors = new Map(); // targetPath -> [{ testFile, kind, title, line }]

    for (const fileEntry of ctx.afterFiles) {
      const relPath = fileEntry.path;
      if (!JS_TS_RE.test(relPath)) continue;
      const inScope = relPath === targetDir || relPath.startsWith(`${targetDir}/`);
      const isRuleTest = RULE_TEST_RE.test(relPath);
      if (!inScope && !isRuleTest) continue;

      const bytes = await ctx.readAfter(relPath);
      if (bytes === null) continue;
      const text = decodeUtf8Strict(bytes, relPath);
      const parsed = parseAndLintWithEslint(relPath, text, { plugins: {}, rules: {}, targetNodeTypes: null });
      if (parsed.syntaxError) continue;

      const edges = extractModuleEdgesAndExports(parsed.ast, parsed.visitorKeys);

      if (isRuleTest) {
        const titles = extractRuleTestTitles(parsed.ast, parsed.visitorKeys);
        if (titles.length > 0) {
          for (const imp of edges.imports) {
            const resolved = resolveModuleSpecifier(relPath, imp.source, fileSet, aliases);
            if (!resolved) continue;
            const list = ruleTestAnchors.get(resolved) ?? [];
            for (const t of titles) {
              list.push({ testFile: relPath, ...t });
            }
            ruleTestAnchors.set(resolved, list);
          }
        }
        continue;
      }

      if (!inScope) continue;
      const exports = extractExportsMeta(text, parsed.ast, parsed.visitorKeys);
      const jsxTags = relPath.endsWith(".tsx") || relPath.endsWith(".jsx")
        ? extractRenderedJsxNames(parsed.ast, parsed.visitorKeys)
        : [];
      const childComponents = [];
      for (const imp of edges.imports) {
        const resolved = resolveModuleSpecifier(relPath, imp.source, fileSet, aliases);
        if (!resolved) continue;
        for (const spec of imp.specifiers) {
          if (spec.local && jsxTags.includes(spec.local)) {
            childComponents.push(`${spec.local} -> ${resolved}`);
          }
        }
      }

      modules.set(relPath, {
        path: relPath,
        exports: exports.sort((a, b) => a.name.localeCompare(b.name)),
        childComponents: [...new Set(childComponents)].sort(),
        hasDynamicImport: edges.hasDynamicImport,
        hasExportAll: edges.hasExportAll,
      });
    }

    const lines = [
      `# 模块结构与规则测试索引：${domain}`,
      "",
      `> 生成范围：\`${targetDir}\`（纯静态 AST 提取，仅供导航；业务逻辑以源码与权威合同为准）`,
      "",
    ];

    const sortedPaths = [...modules.keys()].sort((a, b) => a.localeCompare(b));
    for (const relPath of sortedPaths) {
      const mod = modules.get(relPath);
      const anchors = ruleTestAnchors.get(relPath) ?? [];
      lines.push(`## \`${relPath}\``);
      if (mod.hasDynamicImport) {
        lines.push("- `[存在动态引用，结构树非全量覆盖]`");
      }
      if (mod.exports.length === 0) {
        lines.push("- （无具名导出）");
      } else {
        for (const exp of mod.exports) {
          const blindMark = anchors.length === 0 ? " `[未关联 rule.test，行为以源码与合同为准]`" : "";
          lines.push(`- \`${exp.signature}\` (${exp.kind})${blindMark}`);
        }
      }
      if (mod.childComponents.length > 0) {
        lines.push("- **渲染子组件**：");
        for (const child of mod.childComponents) {
          lines.push(`  - \`${child}\``);
        }
      }
      if (anchors.length > 0) {
        lines.push("- **关联规则测试锚点**：");
        const seen = new Set();
        for (const a of anchors) {
          const key = `${a.testFile}:${a.line}:${a.title}`;
          if (seen.has(key)) continue;
          seen.add(key);
          lines.push(`  - \`${a.testFile}:${a.line}\` — ${a.kind}(\`${a.title}\`)`);
        }
      }
      lines.push("");
    }

    const markdown = `${lines.join("\n").trimEnd()}\n`;
    await ctx.recheck();

    const absOutput = path.join(ctx.repoRoot, outputPath);
    if (checkOnly) {
      let existing;
      try {
        existing = await readFile(absOutput, "utf8");
      } catch {
        return buildRunReport({
          diagnostics: [toolError("CONFIG_ERROR", `index file does not exist for --check: ${outputPath}`)],
          snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash: null },
          tool,
          checks: [],
        });
      }
      if (existing !== markdown) {
        const diag = {
          kind: "violation",
          code: "RULE_VIOLATION",
          rule: "harness/index-drift",
          message: `Module index '${outputPath}' is out of date; regenerate via 'harness index --write'.`,
          path: outputPath,
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          scope: null,
          metric: null,
        };
        return buildRunReport({
          diagnostics: [diag],
          snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash: null },
          tool,
          checks: [
            {
              id: "index",
              outcome: "violation",
              diagnostics: [diag],
              baselineHits: [],
              scopes: [],
              executions: [],
              filesExamined: sortedPaths.length,
            },
          ],
        });
      }
    } else if (shouldWrite) {
      await mkdir(path.dirname(absOutput), { recursive: true });
      await writeFile(absOutput, markdown, "utf8");
    }

    return {
      schemaVersion: 1,
      outcome: "pass",
      diagnostics: [],
      snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash: null },
      tool,
      outputPath,
      filesExamined: sortedPaths.length,
      markdown,
    };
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
