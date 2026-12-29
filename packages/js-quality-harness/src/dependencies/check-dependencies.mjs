import path from "node:path";
import { HarnessError, resultOutcome, toolError } from "../result.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";
import { validateDependenciesPolicy } from "./policy.mjs";

const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const INDEX_FILES = new Set(["index.ts", "index.tsx", "index.js", "index.jsx", "index.mts", "index.mjs"]);
const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareStrings(a, b) {
  const left = a ?? "";
  const right = b ?? "";
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareDiagnostics(a, b) {
  return (
    compareStrings(a.path, b.path) ||
    (a.range?.start.line ?? 0) - (b.range?.start.line ?? 0) ||
    (a.range?.start.column ?? 0) - (b.range?.start.column ?? 0) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.rule, b.rule) ||
    compareStrings(a.message, b.message)
  );
}

function emptyResult(diagnostics = [], filesExamined = null) {
  return {
    id: "dependencies",
    outcome: resultOutcome(diagnostics),
    diagnostics,
    baselineHits: [],
    scopes: [],
    executions: [],
    filesExamined,
  };
}

function nodeRange(node) {
  if (!node?.loc) return { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } };
  return {
    start: { line: node.loc.start.line, column: node.loc.start.column + 1 },
    end: { line: node.loc.end.line, column: node.loc.end.column + 1 },
  };
}

function validateContext(ctx) {
  if (!isPlainObject(ctx)) throw new HarnessError("INVALID_ARGUMENT", "check context must be an object");
  if (!Array.isArray(ctx.afterFiles)) throw new HarnessError("INVALID_ARGUMENT", "check context must provide afterFiles");
  if (typeof ctx.readAfter !== "function") throw new HarnessError("INVALID_ARGUMENT", "check context must provide readAfter");
}

function walkAst(root, visitorKeys, visitor) {
  if (!root || typeof root !== "object") return;
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    visitor(node);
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
}

export function extractModuleEdgesAndExports(ast, visitorKeys) {
  const imports = [];
  const namedExports = new Set();
  let hasDynamicImport = false;
  let hasExportAll = false;

  for (const stmt of ast.body ?? []) {
    if (stmt.type === "ImportDeclaration" && typeof stmt.source?.value === "string") {
      const specifiers = (stmt.specifiers ?? []).map((spec) => {
        if (spec.type === "ImportSpecifier") return { kind: "named", imported: spec.imported?.name ?? spec.imported?.value ?? null, local: spec.local?.name ?? null };
        if (spec.type === "ImportDefaultSpecifier") return { kind: "default", imported: "default", local: spec.local?.name ?? null };
        if (spec.type === "ImportNamespaceSpecifier") return { kind: "namespace", imported: "*", local: spec.local?.name ?? null };
        return { kind: "side-effect", imported: null, local: null };
      });
      imports.push({
        source: stmt.source.value,
        node: stmt,
        kind: stmt.importKind === "type" ? "type-import" : "import",
        specifiers,
      });
    } else if (stmt.type === "ExportNamedDeclaration") {
      if (typeof stmt.source?.value === "string") {
        const specifiers = (stmt.specifiers ?? []).map((s) => ({
          kind: "named",
          imported: s.local?.name ?? s.local?.value ?? null,
          exported: s.exported?.name ?? s.exported?.value ?? null,
        }));
        imports.push({ source: stmt.source.value, node: stmt, kind: "re-export", specifiers });
      }
      if (stmt.declaration) {
        const decl = stmt.declaration;
        if (decl.id?.name) namedExports.add(decl.id.name);
        if (decl.type === "VariableDeclaration") {
          for (const d of decl.declarations ?? []) {
            if (d.id?.type === "Identifier") namedExports.add(d.id.name);
          }
        }
      }
      for (const spec of stmt.specifiers ?? []) {
        const name = spec.exported?.name ?? spec.exported?.value;
        if (name) namedExports.add(name);
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      hasExportAll = true;
      if (typeof stmt.source?.value === "string") {
        imports.push({
          source: stmt.source.value,
          node: stmt,
          kind: "re-export-all",
          specifiers: [{ kind: "namespace", imported: "*", local: null }],
        });
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      namedExports.add("default");
    }
  }

  walkAst(ast, visitorKeys, (node) => {
    if (node.type === "ImportExpression") {
      if (node.source?.type === "Literal" && typeof node.source.value === "string") {
        imports.push({ source: node.source.value, node, kind: "dynamic-import", specifiers: [] });
      } else {
        hasDynamicImport = true;
      }
    } else if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments.length >= 1
    ) {
      if (node.arguments[0]?.type === "Literal" && typeof node.arguments[0].value === "string") {
        imports.push({ source: node.arguments[0].value, node, kind: "require", specifiers: [] });
      } else {
        hasDynamicImport = true;
      }
    }
  });

  return { imports, namedExports, hasDynamicImport, hasExportAll };
}

export function resolveRelativeModule(fromPath, specifier, fileSet) {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return null;
  if (specifier.startsWith("/")) return null;
  const fromDir = path.posix.dirname(fromPath);
  const base = path.posix.normalize(path.posix.join(fromDir, specifier));
  if (base.startsWith("..")) return null;

  if (fileSet.has(base)) return base;
  const ext = path.posix.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
    const mapped =
      ext === ".js" ? [".ts", ".tsx", ".js", ".jsx"] :
      ext === ".jsx" ? [".tsx", ".jsx"] :
      ext === ".mjs" ? [".mts", ".mjs"] :
      [".cts", ".cjs"];
    for (const candidateExt of mapped) {
      const candidate = stem + candidateExt;
      if (fileSet.has(candidate)) return candidate;
    }
  }
  for (const candidateExt of RESOLVE_EXTS) {
    const candidate = base + candidateExt;
    if (fileSet.has(candidate)) return candidate;
  }
  for (const indexName of INDEX_FILES) {
    const candidate = path.posix.join(base, indexName);
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

export async function loadTsconfigPathAliases(ctx) {
  const aliases = [];
  for (const candidate of ["tsconfig.json", "tsconfig.base.json"]) {
    const bytes = await ctx.readAfter(candidate);
    if (!bytes) continue;
    let parsed;
    try {
      const stripped = bytes.toString("utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      parsed = JSON.parse(stripped);
    } catch {
      continue;
    }
    const opts = parsed?.compilerOptions;
    if (!opts?.paths || typeof opts.paths !== "object") continue;
    const baseUrl = typeof opts.baseUrl === "string" ? opts.baseUrl : ".";
    for (const [pattern, targets] of Object.entries(opts.paths)) {
      if (!Array.isArray(targets)) continue;
      aliases.push({
        pattern,
        baseDir: path.posix.normalize(path.posix.join(path.posix.dirname(candidate), baseUrl)),
        targets: targets.filter((t) => typeof t === "string"),
      });
    }
  }
  return aliases;
}

export function resolveModuleSpecifier(fromPath, specifier, fileSet, aliases = []) {
  const rel = resolveRelativeModule(fromPath, specifier, fileSet);
  if (rel) return rel;

  for (const alias of aliases) {
    const starIdx = alias.pattern.indexOf("*");
    if (starIdx === -1) {
      if (specifier !== alias.pattern) continue;
      for (const target of alias.targets) {
        const joined = path.posix.normalize(path.posix.join(alias.baseDir, target));
        const res = resolveRelativeModule("package.json", joined.startsWith(".") ? joined : `./${joined}`, fileSet);
        if (res) return res;
      }
    } else {
      const prefix = alias.pattern.slice(0, starIdx);
      const suffix = alias.pattern.slice(starIdx + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      const wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
      for (const target of alias.targets) {
        const replaced = target.replace("*", wildcard);
        const joined = path.posix.normalize(path.posix.join(alias.baseDir, replaced));
        const res = resolveRelativeModule("package.json", joined.startsWith(".") ? joined : `./${joined}`, fileSet);
        if (res) return res;
      }
    }
  }
  return null;
}

function escapeRegex(value) {
  return value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

function compileWildcardPrefix(prefix) {
  return prefix
    .split("/")
    .map((segment) => {
      if (segment === "*") return "[^/]+";
      if (segment === "**") return ".*";
      return escapeRegex(segment).replaceAll("*", "[^/]*");
    })
    .join("/");
}

function matchDisallowPattern(specifier, resolvedPath, pattern) {
  const trimmed = pattern.trim();
  const testCandidates = (predicate) => predicate(specifier) || (resolvedPath ? predicate(resolvedPath) : false);
  if (trimmed.endsWith("/**")) {
    const prefix = trimmed.slice(0, -3);
    if (!prefix.includes("*")) {
      return testCandidates((c) => c === prefix || c.startsWith(`${prefix}/`));
    }
    const re = new RegExp(`^${compileWildcardPrefix(prefix)}(?:/.*)?$`);
    return testCandidates((c) => re.test(c));
  }
  if (trimmed.endsWith("/*")) {
    const prefix = trimmed.slice(0, -2);
    if (!prefix.includes("*")) {
      return testCandidates((c) => c.startsWith(`${prefix}/`));
    }
    const re = new RegExp(`^${compileWildcardPrefix(prefix)}/.+$`);
    return testCandidates((c) => re.test(c));
  }
  if (trimmed.includes("*")) {
    const re = new RegExp(`^${escapeRegex(trimmed).replaceAll("*", ".*")}$`);
    return testCandidates((c) => re.test(c));
  }
  return testCandidates((c) => c === trimmed || c.startsWith(`${trimmed}/`));
}

function findComponentDirRoot(targetPath, componentDirRoots) {
  let dir = path.posix.dirname(targetPath);
  while (dir && dir !== ".") {
    if (componentDirRoots.has(dir)) {
      return dir;
    }
    const parent = path.posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function findCycles(graph) {
  const visited = new Set();
  const inStack = new Set();
  const stack = [];
  const cycleKeys = new Set();
  const cycles = [];

  const nodes = [...graph.keys()].sort(compareStrings);

  function dfs(node) {
    visited.add(node);
    inStack.add(node);
    stack.push(node);

    const neighbors = [...(graph.get(node) ?? [])].sort(compareStrings);
    for (const next of neighbors) {
      if (!graph.has(next)) continue;
      if (!visited.has(next)) {
        dfs(next);
      } else if (inStack.has(next)) {
        const startIdx = stack.indexOf(next);
        const cycle = stack.slice(startIdx);
        // Canonical rotation for deduplication
        let minIdx = 0;
        for (let i = 1; i < cycle.length; i += 1) {
          if (cycle[i] < cycle[minIdx]) minIdx = i;
        }
        const canonical = [...cycle.slice(minIdx), ...cycle.slice(0, minIdx)];
        const key = canonical.join(" -> ");
        if (!cycleKeys.has(key)) {
          cycleKeys.add(key);
          cycles.push(canonical);
        }
      }
    }

    stack.pop();
    inStack.delete(node);
  }

  for (const node of nodes) {
    if (!visited.has(node)) dfs(node);
  }
  return cycles;
}

function createRestrictedGlobalsRule(globalConfigs) {
  return {
    meta: {
      type: "problem",
      docs: { description: "Disallow direct use of restricted global identifiers." },
      schema: [],
    },
    create(context) {
      const activeNames = new Map();
      for (const cfg of globalConfigs) {
        for (const name of cfg.globals) {
          if (!activeNames.has(name)) {
            activeNames.set(name, cfg.message);
          }
        }
      }
      if (activeNames.size === 0) return {};

      function checkRef(ref) {
        if (!ref.isReadOnly() && !ref.isReadWrite() && !ref.isWriteOnly()) return;
        const name = ref.identifier.name;
        if (!activeNames.has(name)) return;
        if (ref.resolved && ref.resolved.defs.length > 0) return;
        const customMessage = activeNames.get(name);
        context.report({
          node: ref.identifier,
          message: customMessage ?? `Direct usage of restricted global '${name}' is disallowed; use the designated infrastructure wrapper.`,
        });
      }

      return {
        "Program:exit"(node) {
          const scope = context.sourceCode?.getScope?.(node);
          if (!scope) return;
          const queue = [scope];
          while (queue.length > 0) {
            const current = queue.shift();
            for (const ref of current.references ?? []) {
              checkRef(ref);
            }
            for (const child of current.childScopes ?? []) {
              queue.push(child);
            }
          }
        },
      };
    },
  };
}

function matchesIgnorePatterns(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return !matchesEslintGlobs(relPath, [() => true], patterns);
}

export async function checkDependencies(ctx, policy) {
  let validated;
  try {
    validateContext(ctx);
    validated = validateDependenciesPolicy(policy, { required: true });
  } catch (error) {
    const code = error instanceof HarnessError && error.code ? error.code : "INVALID_ARGUMENT";
    return emptyResult([toolError(code, String(error?.message || error))], null);
  }

  const allFileSet = new Set(ctx.afterFiles.map((f) => f.path));
  const aliases = await loadTsconfigPathAliases(ctx);
  const componentDirRoots = new Set();
  if (validated.componentDirectoryImports.enabled) {
    for (const relPath of allFileSet) {
      const base = path.posix.basename(relPath);
      if (!INDEX_FILES.has(base)) continue;
      const dir = path.posix.dirname(relPath);
      if (dir === ".") continue;
      const dirs = validated.componentDirectoryImports.directories;
      if (dirs.length === 0 || matchesEslintGlobs(relPath, dirs, [])) {
        componentDirRoots.add(dir);
      }
    }
  }

  const diagnostics = [];
  const graph = new Map();
  const parsedFiles = new Map();
  const importedNamesByTarget = new Map();
  const wildcardImportedTargets = new Set();
  let filesExamined = 0;

  for (const fileEntry of ctx.afterFiles) {
    const relPath = fileEntry.path;
    if (!matchesEslintGlobs(relPath, validated.files, validated.ignores)) continue;
    const bytes = await ctx.readAfter(relPath);
    if (bytes === null) continue;
    filesExamined += 1;

    let text;
    try {
      text = decodeUtf8Strict(bytes, relPath);
    } catch (error) {
      diagnostics.push({
        kind: "tool-error",
        code: "SYNTAX_ERROR",
        rule: null,
        message: error.message,
        path: relPath,
        range: null,
        scope: null,
        metric: null,
      });
      continue;
    }

    const matchingGlobalRules = validated.restrictedGlobals.filter((cfg) =>
      matchesEslintGlobs(relPath, cfg.files, cfg.ignores)
    );
    const plugins = {};
    const rules = {};
    if (matchingGlobalRules.length > 0) {
      plugins.harness = { rules: { "no-restricted-globals": createRestrictedGlobalsRule(matchingGlobalRules) } };
      rules["harness/no-restricted-globals"] = "error";
    }

    const parsed = parseAndLintWithEslint(relPath, text, { plugins, rules, targetNodeTypes: null });
    if (parsed.syntaxError) {
      diagnostics.push({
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

    for (const hit of parsed.hits) {
      diagnostics.push({
        kind: "violation",
        code: "RULE_VIOLATION",
        rule: hit.rule,
        message: hit.message,
        path: relPath,
        range: hit.range,
        scope: null,
        metric: null,
      });
    }

    const meta = extractModuleEdgesAndExports(parsed.ast, parsed.visitorKeys);
    parsedFiles.set(relPath, meta);
    const deps = new Set();
    graph.set(relPath, deps);

    const matchingImportRules = validated.restrictedImports.filter((cfg) =>
      matchesEslintGlobs(relPath, cfg.from, cfg.ignores)
    );

    for (const edge of meta.imports) {
      const resolved = resolveModuleSpecifier(relPath, edge.source, allFileSet, aliases);
      if (resolved) {
        if (edge.kind !== "type-import") {
          deps.add(resolved);
        }
        let nameSet = importedNamesByTarget.get(resolved);
        if (!nameSet) {
          nameSet = new Set();
          importedNamesByTarget.set(resolved, nameSet);
        }
        if (edge.specifiers.length === 0) {
          wildcardImportedTargets.add(resolved);
        }
        for (const spec of edge.specifiers) {
          if (spec.kind === "namespace" || spec.kind === "side-effect") {
            wildcardImportedTargets.add(resolved);
          } else if (spec.imported) {
            nameSet.add(spec.imported);
          }
        }
      }

      // Restricted imports
      for (const rule of matchingImportRules) {
        const hitPattern = rule.disallow.find((pattern) => matchDisallowPattern(edge.source, resolved, pattern));
        if (hitPattern) {
          diagnostics.push({
            kind: "violation",
            code: "RULE_VIOLATION",
            rule: "harness/no-restricted-imports",
            message:
              rule.message ??
              `Importing '${edge.source}'${rule.name ? ` (${rule.name})` : ""} violates restricted import pattern '${hitPattern}'.`,
            path: relPath,
            range: nodeRange(edge.node),
            scope: null,
            metric: null,
          });
        }
      }

      // Component directory deep imports
      if (
        validated.componentDirectoryImports.enabled &&
        resolved &&
        !matchesIgnorePatterns(relPath, validated.componentDirectoryImports.ignores)
      ) {
        const compRoot = findComponentDirRoot(resolved, componentDirRoots);
        if (compRoot) {
          const isInsideSameComp = relPath === compRoot || relPath.startsWith(`${compRoot}/`);
          const targetBase = path.posix.basename(resolved);
          const isEntry = path.posix.dirname(resolved) === compRoot && INDEX_FILES.has(targetBase);
          if (!isInsideSameComp && !isEntry) {
            diagnostics.push({
              kind: "violation",
              code: "RULE_VIOLATION",
              rule: "harness/component-directory-imports",
              message: `Deep import '${edge.source}' bypasses component directory entry '${compRoot}/index'.`,
              path: relPath,
              range: nodeRange(edge.node),
              scope: null,
              metric: null,
            });
          }
        }
      }
    }
  }

  if (validated.noCircular) {
    const cycles = findCycles(graph);
    for (const cycle of cycles) {
      diagnostics.push({
        kind: "violation",
        code: "RULE_VIOLATION",
        rule: "harness/no-circular-dependency",
        message: `Circular dependency detected: ${cycle.join(" -> ")} -> ${cycle[0]}.`,
        path: cycle[0],
        range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
        scope: null,
        metric: null,
      });
    }
  }

  if (validated.noUnusedExports.enabled) {
    const { entryFiles, ignores } = validated.noUnusedExports;
    for (const [relPath, meta] of parsedFiles.entries()) {
      if (matchesIgnorePatterns(relPath, ignores)) continue;
      if (matchesIgnorePatterns(relPath, entryFiles)) continue;
      if (INDEX_FILES.has(path.posix.basename(relPath)) && entryFiles.length === 0) continue;
      if (wildcardImportedTargets.has(relPath)) continue;

      const used = importedNamesByTarget.get(relPath) ?? new Set();
      for (const exportName of [...meta.namedExports].sort(compareStrings)) {
        if (!used.has(exportName)) {
          diagnostics.push({
            kind: "violation",
            code: "RULE_VIOLATION",
            rule: "harness/no-unused-exports",
            message: `Export '${exportName}' is not statically imported by any checked file.`,
            path: relPath,
            range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
            scope: null,
            metric: null,
          });
        }
      }
    }
  }

  diagnostics.sort(compareDiagnostics);
  return emptyResult(diagnostics, filesExamined);
}
