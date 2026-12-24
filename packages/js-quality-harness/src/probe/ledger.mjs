import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readPolicy } from "../read-policy.mjs";
import { HarnessError, toolError } from "../result.mjs";
import { captureSnapshot } from "../snapshot/capture.mjs";
import { buildRunReport, readToolMetadata } from "../snapshot/session.mjs";
import { validateProbePolicy } from "./policy.mjs";
import { scanSnapshotSuspects } from "./scan-suspects.mjs";

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseLedger(bytes, ledgerPath) {
  if (bytes === null) {
    return { version: 1, approvals: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new HarnessError("INVALID_POLICY", `corrupt escape ledger ${ledgerPath}: ${error.message}`);
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.approvals)) {
    throw new HarnessError("INVALID_POLICY", `invalid escape ledger schema in ${ledgerPath}`);
  }
  for (let i = 0; i < parsed.approvals.length; i += 1) {
    const entry = parsed.approvals[i];
    if (
      !isPlainObject(entry) ||
      typeof entry.rule !== "string" ||
      typeof entry.file !== "string" ||
      typeof entry.astHash !== "string" ||
      typeof entry.reason !== "string" ||
      !entry.reason.trim()
    ) {
      throw new HarnessError("INVALID_POLICY", `invalid approval entry at index ${i} in ${ledgerPath}`);
    }
  }
  return parsed;
}

function approvalKey(item) {
  return `${item.rule}\0${item.file}\0${item.astHash}`;
}

export async function approveEscape(options, { packageRoot = path.resolve(new URL("../..", import.meta.url).pathname) } = {}) {
  const tool = await readToolMetadata(packageRoot);
  if (typeof options.reason !== "string" || !options.reason.trim()) {
    return buildRunReport({
      diagnostics: [toolError("INVALID_ARGUMENT", "approve requires a non-empty reason")],
      snapshot: null,
      tool,
      checks: [],
    });
  }
  if (typeof options.targetId !== "string" || !options.targetId.trim()) {
    return buildRunReport({
      diagnostics: [toolError("INVALID_ARGUMENT", "approve requires a suspect id or astHash")],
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
    const { policy, policyHash } = await readPolicy(ctx, options.policyPath, []);
    const probePolicy = validateProbePolicy(policy.probe, { required: true });
    const scan = await scanSnapshotSuspects(ctx, probePolicy);
    const match = scan.newOrModified.find(
      (item) => item.id === options.targetId || item.astHash === options.targetId
    );
    if (!match) {
      throw new HarnessError("INVALID_ARGUMENT", `no NEW_OR_MODIFIED_SUSPECT matches '${options.targetId}'`);
    }

    const ledgerBytes = await ctx.readAfter(probePolicy.ledgerPath);
    const ledger = parseLedger(ledgerBytes, probePolicy.ledgerPath);
    const key = approvalKey(match);
    const existingIdx = ledger.approvals.findIndex((entry) => approvalKey(entry) === key);
    const record = {
      id: match.id,
      rule: match.rule,
      file: match.file,
      symbol: match.symbol,
      astHash: match.astHash,
      reason: options.reason.trim(),
      approvedAt: new Date().toISOString(),
    };
    if (existingIdx >= 0) {
      ledger.approvals[existingIdx] = record;
    } else {
      ledger.approvals.push(record);
    }

    const outAbs = path.join(ctx.repoRoot, probePolicy.ledgerPath);
    await mkdir(path.dirname(outAbs), { recursive: true });
    await writeFile(outAbs, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");

    return {
      schemaVersion: 1,
      outcome: "pass",
      diagnostics: [],
      snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash },
      tool,
      ledgerPath: probePolicy.ledgerPath,
      approved: record,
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

export async function verifyEscapes(options, { packageRoot = path.resolve(new URL("../..", import.meta.url).pathname) } = {}) {
  const tool = await readToolMetadata(packageRoot);
  let ctx;
  try {
    ctx = await captureSnapshot({
      repoRoot: options.repoRoot,
      target: options.target ?? "worktree",
      base: options.base ?? null,
    });
    const { policy, policyHash } = await readPolicy(ctx, options.policyPath, []);
    const probePolicy = validateProbePolicy(policy.probe, { required: true });

    // Never trust client-side suspects.json: always re-scan from the captured Git snapshot.
    const scan = await scanSnapshotSuspects(ctx, probePolicy);
    const ledgerBytes = await ctx.readAfter(probePolicy.ledgerPath);
    const ledger = parseLedger(ledgerBytes, probePolicy.ledgerPath);
    await ctx.recheck();

    const approvedKeys = new Set(ledger.approvals.map(approvalKey));
    const diagnostics = [];
    for (const item of scan.newOrModified) {
      if (!approvedKeys.has(approvalKey(item))) {
        diagnostics.push({
          kind: "violation",
          code: "RULE_VIOLATION",
          rule: item.rule,
          message: `Unapproved Tier B escape (${item.id}) in ${item.symbol}; resolve via L2 review or register astHash ${item.astHash} in ${probePolicy.ledgerPath}.`,
          path: item.file,
          range: item.range,
          scope: null,
          metric: null,
        });
      }
    }

    return buildRunReport({
      diagnostics,
      snapshot: { baseRevision: ctx.baseRevision, targetIdentity: ctx.targetIdentity, policyHash },
      tool,
      checks: [
        {
          id: "verify-escapes",
          outcome: diagnostics.length === 0 ? "pass" : "violation",
          diagnostics,
          baselineHits: [],
          scopes: [],
          executions: [],
          filesExamined: scan.suspects.length,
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
