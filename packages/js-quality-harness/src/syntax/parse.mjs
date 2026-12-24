import path from "node:path";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { HarnessError } from "../result.mjs";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const lintRunner = new Linter({ configType: "flat", cwd: "/harness-virtual-root" });

/**
 * Decode a Buffer strictly as UTF-8, failing closed with SYNTAX_ERROR on invalid byte sequences.
 */
export function decodeUtf8Strict(buffer, relPath) {
  try {
    return utf8Decoder.decode(buffer);
  } catch (error) {
    throw new HarnessError("SYNTAX_ERROR", `file is not valid UTF-8 (${relPath}): ${error.message}`);
  }
}

function sourceTypeForPath(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  return ext === ".cjs" || ext === ".cts" ? "commonjs" : "module";
}

function spanKey(line, column, endLine, endColumn) {
  return `${line}:${column}:${endLine}:${endColumn}`;
}

function indexAstNodes(root, visitorKeys, targetNodeTypes) {
  const bySpan = new Map();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    if (typeof node.type === "string" && targetNodeTypes.has(node.type) && node.loc) {
      const key = spanKey(
        node.loc.start.line,
        node.loc.start.column + 1,
        node.loc.end.line,
        node.loc.end.column + 1
      );
      if (!bySpan.has(key)) {
        bySpan.set(key, node);
      }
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
  return bySpan;
}

function buildSyntaxErrorRange(msg) {
  const line = Number.isInteger(msg?.line) && msg.line >= 1 ? msg.line : null;
  const column = Number.isInteger(msg?.column) && msg.column >= 1 ? msg.column : null;
  if (line === null || column === null) return null;
  const endLine = Number.isInteger(msg?.endLine) && msg.endLine >= line ? msg.endLine : line;
  const endColumn =
    Number.isInteger(msg?.endColumn) && msg.endColumn >= 1 && (endLine > line || msg.endColumn >= column)
      ? msg.endColumn
      : column;
  return {
    start: { line, column },
    end: { line: endLine, column: endColumn },
  };
}

/**
 * Parse and lint `text` as `relPath` using locked ESLint 10.13.0 and typescript-eslint 8.71.2,
 * with inline disable directives disabled and exact AST node resolution.
 */
export function parseAndLintWithEslint(relPath, text, { plugins = {}, rules = {}, targetNodeTypes }) {
  let capturedAst = null;
  let capturedVisitorKeys = null;

  const capturingParser = {
    meta: tseslint.parser.meta,
    parseForESLint(code, options) {
      const result = tseslint.parser.parseForESLint(code, options);
      capturedAst = result.ast;
      capturedVisitorKeys = result.visitorKeys ?? null;
      return result;
    },
  };

  let messages;
  try {
    messages = lintRunner.verify(
      text,
      [
        {
          files: [() => true],
          languageOptions: {
            parser: capturingParser,
            parserOptions: {
              ecmaVersion: "latest",
              sourceType: sourceTypeForPath(relPath),
              ecmaFeatures: { jsx: true },
            },
          },
          linterOptions: {
            noInlineConfig: true,
            reportUnusedDisableDirectives: "off",
          },
          plugins,
          rules,
        },
      ],
      relPath
    );
  } catch (error) {
    return {
      syntaxError: {
        message: String(error?.message || error),
        range: null,
      },
      ast: null,
      hits: [],
    };
  }

  const fatal = messages.find((msg) => msg.fatal === true);
  if (fatal) {
    return {
      syntaxError: {
        message: fatal.message || "Parsing error",
        range: buildSyntaxErrorRange(fatal),
      },
      ast: null,
      hits: [],
    };
  }

  if (!capturedAst) {
    return {
      syntaxError: {
        message: `parser produced no AST for ${relPath}`,
        range: null,
      },
      ast: null,
      hits: [],
    };
  }

  const ruleMessages = messages.filter((msg) => Boolean(msg.ruleId));
  const shouldMapNodes = targetNodeTypes !== null && targetNodeTypes !== undefined;
  const nodeBySpan =
    shouldMapNodes && ruleMessages.length > 0 && targetNodeTypes.size > 0
      ? indexAstNodes(capturedAst, capturedVisitorKeys, targetNodeTypes)
      : null;
  const hits = [];
  for (const msg of ruleMessages) {
    const endLine = msg.endLine ?? msg.line;
    const endColumn = msg.endColumn ?? msg.column;
    const key = spanKey(msg.line, msg.column, endLine, endColumn);
    let node = null;
    let nodeType = null;
    if (shouldMapNodes) {
      node = nodeBySpan?.get(key);
      if (!node) {
        throw new HarnessError(
          "UNEXPECTED_ERROR",
          `unable to map diagnostic from rule '${msg.ruleId}' in ${relPath} at ${key} to an AST node`
        );
      }
      nodeType = node.type;
    }
    hits.push({
      rule: msg.ruleId,
      message: msg.message,
      node,
      nodeType,
      range: {
        start: { line: msg.line, column: msg.column },
        end: { line: endLine, column: endColumn },
      },
    });
  }

  return {
    syntaxError: null,
    ast: capturedAst,
    visitorKeys: capturedVisitorKeys,
    hits,
  };
}
