import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { approveEscape, verifyEscapes } from "../src/probe/ledger.mjs";
import { runProbe } from "../src/probe/scan-suspects.mjs";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Probe Test",
  GIT_AUTHOR_EMAIL: "probe@example.com",
  GIT_COMMITTER_NAME: "Probe Test",
  GIT_COMMITTER_EMAIL: "probe@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

async function withRepo(files, fn) {
  const repoRoot = await mkdtemp(path.join(tmpdir(), "probe-ledger-repo-"));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(repoRoot, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, body);
    }
    git(repoRoot, "init", "-b", "main");
    git(repoRoot, "config", "user.name", "Probe Test");
    git(repoRoot, "config", "user.email", "probe@example.com");
    git(repoRoot, "add", "-A");
    git(repoRoot, "commit", "-m", "initial");
    return await fn(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

const POLICY = JSON.stringify(
  {
    version: 1,
    typecheck: null,
    expressions: [],
    parameters: null,
    probe: {
      files: ["src/**/*.{ts,tsx}"],
      ignores: [],
    },
  },
  null,
  2
);

test("probe classifies untouched legacy useEffect as LEGACY_UNCHANGED, ignores DOM-only refs, and flags new/modified escapes", async () => {
  await withRepo(
    {
      "quality-policy.json": POLICY,
      "src/Page.tsx": [
        "import { useEffect, useRef } from 'react';",
        "export function Page() {",
        "  const inputRef = useRef<HTMLInputElement>(null);",
        "  useEffect(() => {",
        "    document.title = 'Home';",
        "  }, []);",
        "  return <div><input ref={inputRef} /><img alt='old' /></div>;",
        "}",
        "",
      ].join("\n"),
    },
    async (repoRoot) => {
      // Modify unrelated JSX line only
      await writeFile(
        path.join(repoRoot, "src/Page.tsx"),
        [
          "import { useEffect, useRef } from 'react';",
          "export function Page() {",
          "  const inputRef = useRef<HTMLInputElement>(null);",
          "  useEffect(() => {",
          "    document.title = 'Home';",
          "  }, []);",
          "  return <div><input ref={inputRef} /><img alt='new-alt' /></div>;",
          "}",
          "",
        ].join("\n")
      );

      const probeUnchanged = await runProbe({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
      assert.equal(probeUnchanged.outcome, "pass");
      assert.equal(probeUnchanged.legacyUnchanged.filter((s) => s.rule === "tier-b/use-effect").length, 1);
      assert.equal(probeUnchanged.newOrModified.length, 0);
      assert.equal(probeUnchanged.suspects.filter((s) => s.rule === "tier-b/control-ref").length, 0);

      // Now verify passes with no unapproved new escapes
      const verifyOk = await verifyEscapes({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
      assert.equal(verifyOk.outcome, "pass");

      // Add a control ref and modify the useEffect -> flagged as NEW_OR_MODIFIED_SUSPECT
      await writeFile(
        path.join(repoRoot, "src/Page.tsx"),
        [
          "import { useEffect, useRef } from 'react';",
          "export function Page() {",
          "  const inputRef = useRef<HTMLInputElement>(null);",
          "  const reqIdRef = useRef(0);",
          "  useEffect(() => {",
          "    reqIdRef.current += 1;",
          "    document.title = 'Updated';",
          "  }, []);",
          "  return <div><input ref={inputRef} /><img alt='new-alt' /></div>;",
          "}",
          "",
        ].join("\n")
      );

      const probeChanged = await runProbe({
        repoRoot,
        target: "worktree",
        policyPath: "quality-policy.json",
        writeSuspects: true,
      });
      assert.ok(probeChanged.newOrModified.some((s) => s.rule === "tier-b/use-effect"));
      assert.ok(probeChanged.newOrModified.some((s) => s.rule === "tier-b/control-ref"));

      // Tampering with .harness/suspects.json must NOT bypass verifyEscapes
      await writeFile(
        path.join(repoRoot, ".harness/suspects.json"),
        JSON.stringify({ suspects: [], newOrModified: [] })
      );
      const verifyBlocked = await verifyEscapes({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
      assert.equal(verifyBlocked.outcome, "violation");
      assert.equal(verifyBlocked.checks[0].diagnostics.length, probeChanged.newOrModified.length);

      // Approve each new suspect -> verify passes
      for (const item of probeChanged.newOrModified) {
        const approved = await approveEscape({
          repoRoot,
          target: "worktree",
          policyPath: "quality-policy.json",
          targetId: item.id,
          reason: "verified external title sync and request sequence tracking",
        });
        assert.equal(approved.outcome, "pass");
      }
      const ledgerJson = JSON.parse(await readFile(path.join(repoRoot, ".harness/escape-approvals.json"), "utf8"));
      assert.equal(ledgerJson.approvals.length, probeChanged.newOrModified.length);

      const verifyAfterApprove = await verifyEscapes({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
      assert.equal(verifyAfterApprove.outcome, "pass");

      // Changing the approved useEffect invalidates astHash -> verify fails again
      await writeFile(
        path.join(repoRoot, "src/Page.tsx"),
        [
          "import { useEffect, useRef } from 'react';",
          "export function Page() {",
          "  const inputRef = useRef<HTMLInputElement>(null);",
          "  const reqIdRef = useRef(0);",
          "  useEffect(() => {",
          "    reqIdRef.current += 2;",
          "    document.title = 'Changed Again';",
          "  }, []);",
          "  return <div><input ref={inputRef} /><img alt='new-alt' /></div>;",
          "}",
          "",
        ].join("\n")
      );
      const verifyInvalidated = await verifyEscapes({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
      assert.equal(verifyInvalidated.outcome, "violation");

      // Corrupt ledger fails closed with tool-error
      await writeFile(path.join(repoRoot, ".harness/escape-approvals.json"), "{ invalid");
      const verifyCorrupt = await verifyEscapes({ repoRoot, target: "worktree", policyPath: "quality-policy.json" });
      assert.equal(verifyCorrupt.outcome, "tool-error");
    }
  );
});
