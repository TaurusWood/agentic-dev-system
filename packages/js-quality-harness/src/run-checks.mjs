import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkDependencies } from "./dependencies/check-dependencies.mjs";
import { runDiffPlan } from "./diff-plan/diff-plan.mjs";
import { checkExpressions } from "./expressions/check-expressions.mjs";
import { runGuardTests } from "./guard-tests/guard-tests.mjs";
import { buildModuleIndex } from "./index/build-index.mjs";
import { checkParameters } from "./parameters/check-parameters.mjs";
import { checkPractices } from "./practices/check-practices.mjs";
import { approveEscape, verifyEscapes } from "./probe/ledger.mjs";
import { runProbe } from "./probe/scan-suspects.mjs";
import { HarnessError, toolError } from "./result.mjs";
import { buildRunReport, readToolMetadata, runWithSnapshotSession } from "./snapshot/session.mjs";
import { checkStructure } from "./structure/check-structure.mjs";
import { checkTypes } from "./typecheck/check-types.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function resolveRunner(checkId) {
  if (checkId === "typecheck") {
    return (ctx, policy, scopes) => checkTypes(ctx, policy.typecheck, scopes);
  }
  if (checkId === "expressions") {
    return (ctx, policy) => checkExpressions(ctx, policy.expressions);
  }
  if (checkId === "parameters") {
    return (ctx, policy) => checkParameters(ctx, policy.parameters);
  }
  if (checkId === "structure") {
    return (ctx, policy) => checkStructure(ctx, policy.structure);
  }
  if (checkId === "practices") {
    return (ctx, policy) => checkPractices(ctx, policy.practices);
  }
  if (checkId === "dependencies") {
    return (ctx, policy) => checkDependencies(ctx, policy.dependencies);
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

export {
  runProbe,
  approveEscape,
  verifyEscapes,
  runGuardTests,
  buildModuleIndex,
  runDiffPlan,
};
