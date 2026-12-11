import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HarnessError, toolError } from "./result.mjs";
import { buildRunReport, readToolMetadata, runWithSnapshotSession } from "./snapshot/session.mjs";
import { checkTypes } from "./typecheck/check-types.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function resolveRunner(checkId) {
  if (checkId === "typecheck") {
    return (ctx, policy, scopes) => checkTypes(ctx, policy.typecheck, scopes);
  }
  if (checkId === "expressions") {
    const modulePath = path.join(packageRoot, "src", "expressions", "check-expressions.mjs");
    if (!existsSync(modulePath)) {
      throw new HarnessError("UNSUPPORTED_CHECK", "check 'expressions' is not implemented yet");
    }
    const mod = await import(pathToFileURL(modulePath).href);
    if (typeof mod.checkExpressions !== "function") {
      throw new HarnessError("UNSUPPORTED_CHECK", "checkExpressions export is missing");
    }
    return (ctx, policy) => mod.checkExpressions(ctx, policy.expressions);
  }
  if (checkId === "parameters") {
    const modulePath = path.join(packageRoot, "src", "parameters", "check-parameters.mjs");
    if (!existsSync(modulePath)) {
      throw new HarnessError("UNSUPPORTED_CHECK", "check 'parameters' is not implemented yet");
    }
    const mod = await import(pathToFileURL(modulePath).href);
    if (typeof mod.checkParameters !== "function") {
      throw new HarnessError("UNSUPPORTED_CHECK", "checkParameters export is missing");
    }
    return (ctx, policy) => mod.checkParameters(ctx, policy.parameters);
  }
  throw new HarnessError("INVALID_ARGUMENT", `unknown check: ${String(checkId)}`);
}

export async function runChecks(options) {
  try {
    return await runWithSnapshotSession(options, { packageRoot, resolveRunner });
  } catch (error) {
    const tool = await readToolMetadata(packageRoot).catch(() => null);
    const code = error instanceof HarnessError && error.code ? error.code : "UNEXPECTED_ERROR";
    return buildRunReport({
      diagnostics: [toolError(code, String(error?.message || error))],
      snapshot: null,
      tool,
      checks: [],
    });
  }
}
