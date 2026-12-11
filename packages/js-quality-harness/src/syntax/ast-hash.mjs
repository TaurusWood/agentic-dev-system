import { createHash } from "node:crypto";

const STRIP_AST_KEYS = new Set([
  "loc",
  "range",
  "start",
  "end",
  "comments",
  "tokens",
  "parent",
]);

function serialiseCanonicalAst(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean" || type === "string") {
    return JSON.stringify(value);
  }
  if (type === "number") {
    if (Number.isNaN(value)) return '{"$number":"NaN"}';
    if (!Number.isFinite(value)) return JSON.stringify({ $number: String(value) });
    if (Object.is(value, -0)) return '{"$number":"-0"}';
    return JSON.stringify(value);
  }
  if (type === "bigint") {
    return JSON.stringify({ $bigint: value.toString() });
  }
  if (value instanceof RegExp) {
    return JSON.stringify({ $regex: value.source, flags: value.flags });
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : serialiseCanonicalAst(item))).join(",")}]`;
  }
  if (type === "object") {
    const keys = Object.keys(value)
      .filter((key) => !STRIP_AST_KEYS.has(key) && value[key] !== undefined)
      .sort();
    const entries = keys.map((key) => `${JSON.stringify(key)}:${serialiseCanonicalAst(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return "null";
}

/**
 * Compute a deterministic SHA-256 hash of a normalized AST subtree.
 * Strips location/token/comment/parent metadata while preserving identifiers and literals.
 */
export function hashNormalizedAst(node) {
  const canonical = serialiseCanonicalAst(node);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Compute a deterministic SHA-256 hash of a normalized function AST node,
 * ignoring the function node's own binding `id` (as well as location/comment/token/parent metadata)
 * while preserving parameters, type annotations, and body semantics.
 */
export function hashNormalizedFunctionStructure(node) {
  if (!node || typeof node !== "object") {
    return hashNormalizedAst(node);
  }
  return hashNormalizedAst({ ...node, id: null });
}
