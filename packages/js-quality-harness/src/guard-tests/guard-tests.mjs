import path from "node:path";
import {
  extractModuleEdgesAndExports,
  loadTsconfigPathAliases,
  resolveModuleSpecifier,
} from "../dependencies/check-dependencies.mjs";
import { readPolicy } from "../read-policy.mjs";
import { HarnessError, toolError } from "../result.mjs";
import { captureSnapshot } from "../snapshot/capture.mjs";
import { buildRunReport, readToolMetadata } from "../snapshot/session.mjs";
import { matchesEslintGlobs } from "../syntax/globs.mjs";
import { decodeUtf8Strict, parseAndLintWithEslint } from "../syntax/parse.mjs";
import { validateGuardTestsPolicy } from "./policy.mjs";

const CONFIG_PATH_KEYS = new Set([
  "setupFiles",
  "globalSetup",
  "environment",
  "snapshotSerializers",
]);

const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);

function matchesAnyPattern(relPath, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return !matchesEslintGlobs(relPath, [() => true], patterns);
}

function isJsTsFile(relPath) {
  return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i.test(relPath);
}

function propertyName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function extractConfigEntryPaths(ast, configRelPath, visitorKeys) {
  const paths = [];
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;

    if (node.type === "Property" && propertyName(node.key) === "test" && node.value?.type === "ObjectExpression") {
      for (const prop of node.value.properties ?? []) {
        if (prop.type !== "Property") continue;
        const keyName = propertyName(prop.key);
        if (!keyName || !CONFIG_PATH_KEYS.has(keyName)) continue;

        const val = prop.value;
        if (val?.type === "Literal" && typeof val.value === "string") {
          paths.push(val.value);
        } else if (val?.type === "ArrayExpression") {
          for (const elem of val.elements ?? []) {
            if (!elem) continue;
            if (elem.type === "Literal" && typeof elem.value === "string") {
              paths.push(elem.value);
            } else {
              throw new HarnessError(
                "CONFIG_ERROR",
                `cannot statically resolve test.${keyName} entry in ${configRelPath}`
              );
            }
          }
        } else {
          throw new HarnessError(
            "CONFIG_ERROR",
            `cannot statically resolve test.${keyName} in ${configRelPath}`
          );
        }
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
  return paths;
}

function resolveConfigTarget(configRelPath, rawTarget, beforeFileSet) {
  if (!rawTarget || rawTarget.startsWith("/") || rawTarget.includes("..")) {
    return null;
  }
  // Vitest resolves setupFiles relative to root (or config dir)
  const fromRoot = path.posix.normalize(rawTarget.replace(/^\.\//, ""));
  if (beforeFileSet.has(fromRoot)) return fromRoot;
  const fromCfg = resolveModuleSpecifier(configRelPath, rawTarget.startsWith(".") ? rawTarget : `./${rawTarget}`, beforeFileSet, []);
  if (fromCfg) return fromCfg;
  const asRootRel = resolveModuleSpecifier("package.json", `./${fromRoot}`, beforeFileSet, []);
  return asRootRel;
}

export async function runGuardTests(options, { packageRoot = path.resolve(new URL("../..", import.meta.url).pathname) } = {}) {
  const tool = await readToolMetadata(packageRoot);
  const allowFreezeBreak = options.allowFreezeBreak === true;
  let ctx;
  try {
    ctx = await captureSnapshot({
      repoRoot: options.repoRoot,
      target: options.target ?? "worktree",
      base: options.base ?? null,
    });
    const { policy: afterPolicy, policyHash } = await readPolicy(ctx, options.policyPath, []);
    const beforePolicyBytes = await ctx.readBefore(options.policyPath);
    let beforeGuardPolicy = null;
    if (beforePolicyBytes !== null) {
      try {
        const parsedBefore = JSON.parse(beforePolicyBytes.toString("utf8"));
        beforeGuardPolicy = validateGuardTestsPolicy(parsedBefore.guardTests, { required: false });
      } catch {
        beforeGuardPolicy = null;
      }
    }
    const afterGuardPolicy = validateGuardTestsPolicy(afterPolicy.guardTests, { required: true });

    const diagnostics = [];

    // 1. Prevent self-modifying guardTests declaration in the same diff.
    if (!allowFreezeBreak && beforeGuardPolicy !== null) {
      if (JSON.stringify(beforeGuardPolicy) !== JSON.stringify(afterGuardPolicy)) {
        diagnostics.push({
          kind: "violation",
          code: "FROZEN_TEST_MODIFIED",
          rule: "guard-tests/policy-modified",
          message: `Modifying guardTests policy declaration in '${options.policyPath}' requires an explicit FREEZE_BREAK.`,
          path: options.policyPath,
          range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
          scope: null,
          metric: null,
        });
      }
    }

    const activePolicy = beforeGuardPolicy ?? afterGuardPolicy;
    const beforeFileSet = new Set(ctx.beforeFiles.map((f) => f.path));
    const aliases = await loadTsconfigPathAliases({
      readAfter: (p) => ctx.readBefore(p),
    });

    const frozenSet = new Set();
    const sutBoundaries = new Set();
    const queue = [];

    // 2. Collect multi-root frozen nodes from the BEFORE snapshot.
    for (const relPath of beforeFileSet) {
      if (matchesAnyPattern(relPath, activePolicy.ignores)) continue;
      if (matchesAnyPattern(relPath, activePolicy.ruleTestFiles)) {
        frozenSet.add(relPath);
        queue.push(relPath);
      } else if (matchesAnyPattern(relPath, activePolicy.configFiles)) {
        frozenSet.add(relPath);
        if (/(vitest|vite)\.config\./i.test(path.posix.basename(relPath))) {
          const bytes = await ctx.readBefore(relPath);
          if (bytes !== null) {
            const text = decodeUtf8Strict(bytes, relPath);
            const parsed = parseAndLintWithEslint(relPath, text, { plugins: {}, rules: {}, targetNodeTypes: null });
            if (parsed.syntaxError) {
              throw new HarnessError("CONFIG_ERROR", `${relPath}: ${parsed.syntaxError.message}`);
            }
            const entryTargets = extractConfigEntryPaths(parsed.ast, relPath, parsed.visitorKeys);
            for (const rawTarget of entryTargets) {
              const resolved = resolveConfigTarget(relPath, rawTarget, beforeFileSet);
              if (resolved && !frozenSet.has(resolved)) {
                frozenSet.add(resolved);
                queue.push(resolved);
              }
            }
            queue.push(relPath);
          }
        }
      }
    }

    // 3. Recursively freeze test support dependencies; stop at declared SUT boundaries.
    const visitedDeps = new Set();
    while (queue.length > 0) {
      const current = queue.shift();
      if (visitedDeps.has(current)) continue;
      visitedDeps.add(current);
      if (!isJsTsFile(current)) continue;

      const bytes = await ctx.readBefore(current);
      if (bytes === null) continue;
      const text = decodeUtf8Strict(bytes, current);
      const parsed = parseAndLintWithEslint(current, text, { plugins: {}, rules: {}, targetNodeTypes: null });
      if (parsed.syntaxError) continue;

      const meta = extractModuleEdgesAndExports(parsed.ast, parsed.visitorKeys);
      for (const edge of meta.imports) {
        const resolved = resolveModuleSpecifier(current, edge.source, beforeFileSet, aliases);
        if (!resolved || frozenSet.has(resolved)) continue;
        if (matchesAnyPattern(resolved, activePolicy.ignores)) continue;
        const isExplicitSupport = matchesAnyPattern(resolved, activePolicy.supportFiles);
        const isSut = matchesAnyPattern(resolved, activePolicy.sutFiles);
        if (isSut && !isExplicitSupport) {
          sutBoundaries.add(resolved);
          continue;
        }
        frozenSet.add(resolved);
        queue.push(resolved);
      }
    }

    // 4. Flag any modification or deletion of frozen files (unless allowFreezeBreak is true).
    if (!allowFreezeBreak) {
      for (const change of ctx.changes) {
        if (change.kind === "modify" || change.kind === "delete" || change.kind === "rename") {
          const hitPath = change.oldPath ?? change.newPath;
          if (hitPath && frozenSet.has(hitPath)) {
            diagnostics.push({
              kind: "violation",
              code: "FROZEN_TEST_MODIFIED",
              rule: "guard-tests/frozen-file",
              message: `Frozen test/support/config file '${hitPath}' was ${change.kind === "delete" ? "deleted" : "modified"}; use explicit FREEZE_BREAK to change test contracts.`,
              path: hitPath,
              range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
              scope: null,
              metric: null,
            });
          }
        }
      }
    }

    await ctx.recheck();

    return {
      ...buildRunReport({
        diagnostics,
        snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash },
        tool,
        checks: [
          {
            id: "guard-tests",
            outcome: diagnostics.length === 0 ? "pass" : "violation",
            diagnostics,
            baselineHits: [],
            scopes: [],
            executions: [],
            filesExamined: frozenSet.size,
          },
        ],
      }),
      frozenFiles: [...frozenSet].sort(),
      sutBoundaries: [...sutBoundaries].sort(),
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
