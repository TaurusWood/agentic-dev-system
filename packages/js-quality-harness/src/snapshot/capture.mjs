import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HarnessError } from "../result.mjs";

const MAX_SYMLINK_EXPANSIONS = 40;

const GIT_SAFE_ARGS = [
  "-c", "core.quotePath=false",
  "-c", "diff.renames=true",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
];

function sha256Hex(bufferOrString) {
  return createHash("sha256").update(bufferOrString).digest("hex");
}

function compareUtf8(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function runGitBuffer(cwd, args, { stdin = null, allowExitCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...GIT_SAFE_ARGS, ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (status, signal) => {
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (signal || !allowExitCodes.includes(status)) {
        reject(new Error(`git ${args[0]} failed (status=${status}, signal=${signal}): ${stderr.trim()}`));
        return;
      }
      resolve({ status, stdout, stderr });
    });
    if (stdin !== null) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    }
  });
}

async function runGitText(cwd, args, options) {
  const result = await runGitBuffer(cwd, args, options);
  return { ...result, stdout: result.stdout.toString("utf8") };
}

function validateRepoRelativePath(value, label = "path") {
  if (typeof value !== "string" || !value || value.includes("\0")) {
    throw new HarnessError("INVALID_ARGUMENT", `${label} must be a non-empty string`);
  }
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new HarnessError("INVALID_ARGUMENT", `${label} must be relative`);
  }
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  const parts = normalised.split("/");
  if (!normalised || normalised === "." || parts.some((part) => !part || part === "." || part === "..")) {
    throw new HarnessError("INVALID_ARGUMENT", `${label} must not escape repository root`);
  }
  return normalised;
}

function isExcludedPath(relPath) {
  if (relPath === ".harness/cache" || relPath.startsWith(".harness/cache/")) return true;
  const parts = relPath.split("/");
  return parts.includes(".git") || parts.includes("node_modules");
}

function assertSupportedTrackedEntry(relPath, mode, type = null) {
  if (mode === "160000" || type === "commit" || relPath === ".gitmodules" || relPath.endsWith("/.gitmodules")) {
    throw new HarnessError("INVALID_ARGUMENT", `submodules are not supported: ${relPath}`);
  }
  const parts = relPath.split("/");
  if (parts.includes(".git")) {
    throw new HarnessError("INVALID_ARGUMENT", `tracked .git entry is not supported: ${relPath}`);
  }
  if (parts.includes("node_modules")) {
    throw new HarnessError("UNSUPPORTED_DEPENDENCY_LAYOUT", `tracked node_modules entry is not supported: ${relPath}`);
  }
  if (relPath === ".harness/cache" || relPath.startsWith(".harness/cache/")) {
    throw new HarnessError("INVALID_ARGUMENT", `tracked .harness/cache entry is not supported: ${relPath}`);
  }
}

async function readBlobsBatch(repoRoot, oids) {
  const uniqueOids = [...new Set(oids)];
  const blobs = new Map();
  if (uniqueOids.length === 0) return blobs;

  const input = Buffer.from(uniqueOids.map((oid) => `${oid}\n`).join(""), "utf8");
  const { stdout } = await runGitBuffer(repoRoot, ["cat-file", "--batch"], { stdin: input });

  let offset = 0;
  for (const expectedOid of uniqueOids) {
    const nl = stdout.indexOf(0x0a, offset);
    if (nl === -1) {
      throw new HarnessError("PROCESS_ERROR", `truncated git cat-file header for ${expectedOid}`);
    }
    const header = stdout.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) {
      throw new HarnessError("INVALID_ARGUMENT", `missing git object: ${expectedOid}`);
    }
    const parts = header.split(" ");
    const oid = parts[0];
    const size = Number(parts[2]);
    if (!oid || !Number.isInteger(size) || size < 0 || offset + size > stdout.length) {
      throw new HarnessError("PROCESS_ERROR", `invalid git cat-file header: ${header}`);
    }
    const bytes = stdout.subarray(offset, offset + size);
    offset += size;
    if (stdout[offset] !== 0x0a) {
      throw new HarnessError("PROCESS_ERROR", `expected trailing newline after blob ${oid}`);
    }
    offset += 1;
    blobs.set(oid, bytes);
  }
  return blobs;
}

function splitNullRecords(buffer) {
  const records = [];
  let start = 0;
  while (start < buffer.length) {
    const end = buffer.indexOf(0x00, start);
    if (end === -1) {
      if (start < buffer.length) records.push(buffer.subarray(start).toString("utf8"));
      break;
    }
    records.push(buffer.subarray(start, end).toString("utf8"));
    start = end + 1;
  }
  return records;
}

function buildDirSet(treeMap) {
  const dirs = new Set();
  if (treeMap.size > 0) dirs.add("");
  for (const relPath of treeMap.keys()) {
    const parts = relPath.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  return dirs;
}

function resolveVirtualEntry(startPath, treeMap, dirSet, { followFinalSymlink = true } = {}) {
  const stack = [];
  const queue = startPath.split("/").filter(Boolean);
  const visited = new Set();
  let expansions = 0;

  while (queue.length > 0) {
    const segment = queue.shift();
    if (segment === "." || segment === "") continue;
    if (segment === "..") {
      if (stack.length === 0) {
        throw new HarnessError("INVALID_ARGUMENT", `symlink escapes captured tree: ${startPath}`);
      }
      stack.pop();
      continue;
    }
    stack.push(segment);
    const currentPath = stack.join("/");
    const entry = treeMap.get(currentPath);
    if (entry && entry.mode === "120000" && (queue.length > 0 || followFinalSymlink)) {
      const visitKey = `${currentPath}\0${queue.join("/")}`;
      expansions += 1;
      if (visited.has(visitKey) || expansions > MAX_SYMLINK_EXPANSIONS) {
        throw new HarnessError("INVALID_ARGUMENT", `cyclic symlink detected at ${currentPath}`);
      }
      visited.add(visitKey);
      const target = entry.bytes.toString("utf8");
      if (!target || target.includes("\0") || target.startsWith("/") || /^[a-zA-Z]:/.test(target)) {
        throw new HarnessError("INVALID_ARGUMENT", `invalid or absolute symlink target at ${currentPath}: ${target}`);
      }
      stack.pop();
      const targetParts = target.split("/");
      queue.unshift(...targetParts);
    }
  }

  const resolved = stack.join("/");
  if (treeMap.has(resolved)) {
    return { type: "file", path: resolved, entry: treeMap.get(resolved) };
  }
  if (dirSet.has(resolved)) {
    return { type: "dir", path: resolved, entry: null };
  }
  throw new HarnessError("INVALID_ARGUMENT", `symlink target is outside captured tree: ${startPath}`);
}

function validateCapturedTree(treeMap) {
  const dirSet = buildDirSet(treeMap);
  for (const [entryPath, entry] of treeMap.entries()) {
    if (entry.mode === "120000") {
      resolveVirtualEntry(entryPath, treeMap, dirSet, { followFinalSymlink: true });
    }
  }
  return dirSet;
}

function buildSortedTree(entries) {
  entries.sort((a, b) => compareUtf8(a.path, b.path));
  const treeMap = new Map();
  const files = [];
  for (const entry of entries) {
    if (treeMap.has(entry.path)) {
      throw new HarnessError("INVALID_ARGUMENT", `duplicate tree entry: ${entry.path}`);
    }
    treeMap.set(entry.path, { mode: entry.mode, bytes: entry.bytes, contentHash: entry.contentHash });
    files.push({ path: entry.path, mode: entry.mode, contentHash: entry.contentHash });
  }
  const dirSet = validateCapturedTree(treeMap);
  return { files, treeMap, dirSet };
}

async function captureCommitTree(repoRoot, commitSha) {
  let stdout;
  try {
    ({ stdout } = await runGitBuffer(repoRoot, ["ls-tree", "-r", "-z", commitSha]));
  } catch (error) {
    throw new HarnessError("INVALID_ARGUMENT", `cannot read commit tree ${commitSha}: ${error.message}`);
  }
  const parsed = [];
  for (const record of splitNullRecords(stdout)) {
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) continue;
    const meta = record.slice(0, tabIndex).split(" ");
    const relPath = record.slice(tabIndex + 1);
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    assertSupportedTrackedEntry(relPath, mode, type);
    parsed.push({ path: relPath, mode, oid });
  }
  const blobs = await readBlobsBatch(repoRoot, parsed.map((item) => item.oid));
  const entries = parsed.map((item) => {
    const bytes = blobs.get(item.oid);
    return { path: item.path, mode: item.mode, bytes, contentHash: sha256Hex(bytes) };
  });
  return buildSortedTree(entries);
}

async function captureIndexTree(repoRoot) {
  const { stdout } = await runGitBuffer(repoRoot, ["ls-files", "--stage", "-z"]);
  const parsed = [];
  for (const record of splitNullRecords(stdout)) {
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) continue;
    const meta = record.slice(0, tabIndex).split(" ");
    const relPath = record.slice(tabIndex + 1);
    const mode = meta[0];
    const oid = meta[1];
    const stage = meta[2];
    if (stage !== "0") {
      throw new HarnessError("INVALID_ARGUMENT", `unmerged index conflict at ${relPath}`);
    }
    assertSupportedTrackedEntry(relPath, mode);
    parsed.push({ path: relPath, mode, oid });
  }
  const blobs = await readBlobsBatch(repoRoot, parsed.map((item) => item.oid));
  const entries = parsed.map((item) => {
    const bytes = blobs.get(item.oid);
    return { path: item.path, mode: item.mode, bytes, contentHash: sha256Hex(bytes) };
  });
  return buildSortedTree(entries);
}

async function hasRealParentDirectoryChain(repoRoot, relPath, dirStatusCache) {
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length - 1; i += 1) {
    const dirRelPath = parts.slice(0, i + 1).join("/");
    const cached = dirStatusCache.get(dirRelPath);
    if (cached !== undefined) {
      if (!cached) return false;
      continue;
    }
    const dirAbsPath = path.join(repoRoot, ...parts.slice(0, i + 1));
    let dirStats;
    try {
      dirStats = await lstat(dirAbsPath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        dirStatusCache.set(dirRelPath, false);
        return false;
      }
      throw error;
    }
    const isRealDir = dirStats.isDirectory();
    dirStatusCache.set(dirRelPath, isRealDir);
    if (!isRealDir) return false;
  }
  return true;
}

async function captureWorktreeTree(repoRoot) {
  const { stdout: stageOut } = await runGitBuffer(repoRoot, ["ls-files", "--stage", "-z"]);
  const trackedSet = new Set();
  for (const record of splitNullRecords(stageOut)) {
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) continue;
    const meta = record.slice(0, tabIndex).split(" ");
    const relPath = record.slice(tabIndex + 1);
    assertSupportedTrackedEntry(relPath, meta[0]);
    trackedSet.add(relPath);
  }

  const { stdout: othersOut } = await runGitBuffer(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const relPath of splitNullRecords(othersOut)) {
    if (relPath.endsWith("/")) {
      throw new HarnessError("INVALID_ARGUMENT", `nested repository is not supported: ${relPath}`);
    }
    if (relPath === ".gitmodules" || relPath.endsWith("/.gitmodules")) {
      throw new HarnessError("INVALID_ARGUMENT", `submodules are not supported: ${relPath}`);
    }
    if (isExcludedPath(relPath)) continue;
    trackedSet.add(relPath);
  }

  const entries = [];
  const dirStatusCache = new Map();
  for (const relPath of trackedSet) {
    if (!(await hasRealParentDirectoryChain(repoRoot, relPath, dirStatusCache))) {
      continue;
    }
    const absPath = path.join(repoRoot, ...relPath.split("/"));
    let stats;
    try {
      stats = await lstat(absPath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    if (stats.isDirectory()) {
      try {
        await lstat(path.join(absPath, ".git"));
        throw new HarnessError("INVALID_ARGUMENT", `nested repository is not supported: ${relPath}`);
      } catch (error) {
        if (error instanceof HarnessError) throw error;
        if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
        throw error;
      }
    }
    if (stats.isSymbolicLink()) {
      const linkTarget = await readlink(absPath);
      const bytes = Buffer.from(linkTarget, "utf8");
      entries.push({ path: relPath, mode: "120000", bytes, contentHash: sha256Hex(bytes) });
    } else if (stats.isFile()) {
      const bytes = await readFile(absPath);
      const mode = (stats.mode & 0o100) !== 0 ? "100755" : "100644";
      entries.push({ path: relPath, mode, bytes, contentHash: sha256Hex(bytes) });
    } else {
      throw new HarnessError("INVALID_ARGUMENT", `unsupported filesystem entry at ${relPath}`);
    }
  }
  return buildSortedTree(entries);
}

function computeTargetIdentity(files) {
  const payload = JSON.stringify(files.map((file) => [file.path, file.mode, file.contentHash]));
  return sha256Hex(Buffer.from(payload, "utf8"));
}

async function resolveCommit(repoRoot, ref) {
  if (typeof ref !== "string" || !ref.trim() || ref.startsWith("-") || /[\0\r\n\s]/.test(ref)) {
    throw new HarnessError("INVALID_ARGUMENT", `invalid Git revision: ${String(ref)}`);
  }
  let sha;
  try {
    ({ stdout: sha } = await runGitText(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]));
  } catch {
    throw new HarnessError("INVALID_ARGUMENT", `missing or invalid commit revision: ${ref}`);
  }
  sha = sha.trim();
  if (!sha) {
    throw new HarnessError("INVALID_ARGUMENT", `missing or invalid commit revision: ${ref}`);
  }
  try {
    await runGitBuffer(repoRoot, ["cat-file", "-e", `${sha}^{tree}`]);
  } catch {
    throw new HarnessError("INVALID_ARGUMENT", `commit tree is unavailable locally (shallow clone?): ${sha}`);
  }
  return sha;
}

async function writeTreeEntries(baseDir, entries) {
  for (const [relPath, entry] of entries) {
    const absPath = path.join(baseDir, ...relPath.split("/"));
    await mkdir(path.dirname(absPath), { recursive: true });
    if (entry.mode === "120000") {
      await symlink(entry.bytes.toString("utf8"), absPath);
    } else {
      await writeFile(absPath, entry.bytes);
      if (entry.mode === "100755") {
        await chmod(absPath, 0o755);
      }
    }
  }
}

function formatGitDiffPath(value) {
  let needsQuote = false;
  let escaped = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c) {
      needsQuote = true;
      escaped += `\\${value[i]}`;
    } else if (code === 0x07) {
      needsQuote = true;
      escaped += "\\a";
    } else if (code === 0x08) {
      needsQuote = true;
      escaped += "\\b";
    } else if (code === 0x09) {
      needsQuote = true;
      escaped += "\\t";
    } else if (code === 0x0a) {
      needsQuote = true;
      escaped += "\\n";
    } else if (code === 0x0b) {
      needsQuote = true;
      escaped += "\\v";
    } else if (code === 0x0c) {
      needsQuote = true;
      escaped += "\\f";
    } else if (code === 0x0d) {
      needsQuote = true;
      escaped += "\\r";
    } else if (code < 0x20 || code === 0x7f) {
      needsQuote = true;
      escaped += `\\${code.toString(8).padStart(3, "0")}`;
    } else {
      escaped += value[i];
    }
  }
  return needsQuote ? `"${escaped}"` : escaped;
}

function extractHunks(lines) {
  const hunks = [];
  for (const line of lines) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) continue;
    hunks.push({
      oldStart: Number(match[1]),
      oldCount: match[2] === undefined ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newCount: match[4] === undefined ? 1 : Number(match[4]),
    });
  }
  return hunks;
}

function parsePatchWithRaw(buffer) {
  const rawEntries = [];
  let offset = 0;

  const readCString = () => {
    const end = buffer.indexOf(0x00, offset);
    if (end === -1) return null;
    const text = buffer.subarray(offset, end).toString("utf8");
    offset = end + 1;
    return text;
  };

  while (offset < buffer.length) {
    if (buffer[offset] === 0x00) {
      offset += 1;
      break;
    }
    const metaLine = readCString();
    if (!metaLine) break;
    const status = metaLine.split(" ")[4];
    if (!status) {
      throw new HarnessError("PROCESS_ERROR", `malformed git diff raw line: ${metaLine}`);
    }
    const path1 = readCString();
    if (path1 === null) {
      throw new HarnessError("PROCESS_ERROR", `truncated git diff raw path for status ${status}`);
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      const path2 = readCString();
      if (path2 === null) {
        throw new HarnessError("PROCESS_ERROR", `truncated git diff raw destination path for status ${status}`);
      }
      rawEntries.push({ status, path1, path2 });
    } else {
      rawEntries.push({ status, path1, path2: null });
    }
  }

  const patchText = buffer.subarray(offset).toString("utf8");
  const sections = [];
  if (patchText.length > 0) {
    let current = [];
    for (const line of patchText.split("\n")) {
      if (line.startsWith("diff --git ")) {
        if (current.length > 0) sections.push(current);
        current = [line];
      } else if (current.length > 0) {
        current.push(line);
      }
    }
    if (current.length > 0) sections.push(current);
  }

  const stripPrefix = (p, prefix) => (p.startsWith(prefix) ? p.slice(prefix.length) : p);
  let sectionIndex = 0;
  const consumeSection = (expectedLeft, expectedRight) => {
    const section = sections[sectionIndex];
    const expectedHeader = `diff --git ${formatGitDiffPath(`a/${expectedLeft}`)} ${formatGitDiffPath(`b/${expectedRight}`)}`;
    if (!section || section[0] !== expectedHeader) {
      throw new HarnessError(
        "PROCESS_ERROR",
        `unexpected git diff section header: expected ${expectedHeader}, got ${section?.[0] ?? "<eof>"}`
      );
    }
    sectionIndex += 1;
    return extractHunks(section);
  };

  const changes = rawEntries.map((raw) => {
    if (raw.status === "A") {
      const hunks = consumeSection(raw.path1, raw.path1);
      return { oldPath: null, newPath: stripPrefix(raw.path1, "b/"), kind: "add", hunks };
    }
    if (raw.status === "D") {
      const hunks = consumeSection(raw.path1, raw.path1);
      return { oldPath: stripPrefix(raw.path1, "a/"), newPath: null, kind: "delete", hunks };
    }
    if (raw.status.startsWith("R")) {
      const hunks = consumeSection(raw.path1, raw.path2);
      return { oldPath: stripPrefix(raw.path1, "a/"), newPath: stripPrefix(raw.path2, "b/"), kind: "rename", hunks };
    }
    if (raw.status.startsWith("C")) {
      const hunks = consumeSection(raw.path1, raw.path2);
      return { oldPath: null, newPath: stripPrefix(raw.path2, "b/"), kind: "add", hunks };
    }
    const relPath = stripPrefix(raw.path1, "a/");
    const afterRawPath = `b/${relPath}`;
    if (raw.status === "T") {
      const deleteHunks = consumeSection(raw.path1, raw.path1);
      const addHunks = consumeSection(afterRawPath, afterRawPath);
      return { oldPath: relPath, newPath: relPath, kind: "modify", hunks: [...deleteHunks, ...addHunks] };
    }
    const hunks = consumeSection(raw.path1, afterRawPath);
    return { oldPath: relPath, newPath: relPath, kind: "modify", hunks };
  });

  if (sectionIndex !== sections.length) {
    throw new HarnessError(
      "PROCESS_ERROR",
      `unconsumed git diff sections: consumed ${sectionIndex} of ${sections.length}`
    );
  }

  return changes;
}

async function computeChanges(disposableRoot, beforeTree, afterTree) {
  const allPaths = new Set([...beforeTree.treeMap.keys(), ...afterTree.treeMap.keys()]);
  const diffBefore = [];
  const diffAfter = [];

  for (const relPath of allPaths) {
    const b = beforeTree.treeMap.get(relPath);
    const a = afterTree.treeMap.get(relPath);
    if (b && a && b.mode === a.mode && b.contentHash === a.contentHash) continue;
    if (b) diffBefore.push([relPath, b]);
    if (a) diffAfter.push([relPath, a]);
  }

  if (diffBefore.length === 0 && diffAfter.length === 0) return [];

  const diffDir = path.join(disposableRoot, ".harness-diff-tmp");
  try {
    await mkdir(path.join(diffDir, "a"), { recursive: true });
    await mkdir(path.join(diffDir, "b"), { recursive: true });
    await writeTreeEntries(path.join(diffDir, "a"), diffBefore);
    await writeTreeEntries(path.join(diffDir, "b"), diffAfter);

    const { stdout } = await runGitBuffer(
      diffDir,
      ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--patch-with-raw", "-z", "-M", "-U0", "--no-color", "--", "a", "b"],
      { allowExitCodes: [0, 1] }
    );
    if (stdout.length === 0) return [];
    return parsePatchWithRaw(stdout);
  } finally {
    await rm(diffDir, { recursive: true, force: true });
  }
}

function createTreeReader(tree) {
  return async (relPath) => {
    const normalised = validateRepoRelativePath(relPath, "snapshot read path");
    if (!tree.treeMap.has(normalised)) return null;
    const resolved = resolveVirtualEntry(normalised, tree.treeMap, tree.dirSet, { followFinalSymlink: true });
    if (resolved.type !== "file") return null;
    return Buffer.from(resolved.entry.bytes);
  };
}

export async function captureSnapshot({ repoRoot, target, base }) {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) {
    throw new HarnessError("INVALID_ARGUMENT", "repoRoot must be a non-empty string");
  }
  let repoStats;
  try {
    repoStats = await stat(repoRoot);
  } catch {
    throw new HarnessError("INVALID_ARGUMENT", `repository root does not exist: ${repoRoot}`);
  }
  if (!repoStats.isDirectory()) {
    throw new HarnessError("INVALID_ARGUMENT", `repository root is not a directory: ${repoRoot}`);
  }
  const realRepoRoot = await realpath(repoRoot);

  let isWorkTree;
  let topLevel;
  try {
    ({ stdout: isWorkTree } = await runGitText(realRepoRoot, ["rev-parse", "--is-inside-work-tree"]));
    ({ stdout: topLevel } = await runGitText(realRepoRoot, ["rev-parse", "--show-toplevel"]));
  } catch {
    throw new HarnessError("INVALID_ARGUMENT", `not a Git working tree: ${repoRoot}`);
  }
  if (isWorkTree.trim() !== "true" || (await realpath(topLevel.trim())) !== realRepoRoot) {
    throw new HarnessError("INVALID_ARGUMENT", `repoRoot must be the Git repository root: ${repoRoot}`);
  }

  if (typeof target !== "string" || !target.trim() || target.startsWith("-") || /[\0\r\n]/.test(target)) {
    throw new HarnessError("INVALID_ARGUMENT", `invalid target: ${String(target)}`);
  }

  let mode;
  let baseRevision;
  let targetCommit = null;

  if (target === "worktree" || target === "index") {
    mode = target;
    baseRevision = base !== undefined && base !== null
      ? await resolveCommit(realRepoRoot, base)
      : await resolveCommit(realRepoRoot, "HEAD");
  } else {
    mode = "commit";
    if (base === undefined || base === null || (typeof base === "string" && !base.trim())) {
      throw new HarnessError("INVALID_ARGUMENT", "commit target requires explicit --base revision");
    }
    baseRevision = await resolveCommit(realRepoRoot, base);
    targetCommit = await resolveCommit(realRepoRoot, target);
  }

  const enumerateTarget = async () => {
    if (mode === "worktree") return captureWorktreeTree(realRepoRoot);
    if (mode === "index") return captureIndexTree(realRepoRoot);
    const resolvedTarget = await resolveCommit(realRepoRoot, targetCommit);
    if (resolvedTarget !== targetCommit) {
      throw new HarnessError("INPUT_CHANGED", `target commit changed from ${targetCommit} to ${resolvedTarget}`);
    }
    return captureCommitTree(realRepoRoot, targetCommit);
  };

  const beforeTree = await captureCommitTree(realRepoRoot, baseRevision);
  const afterTree = await enumerateTarget();
  const targetIdentity = computeTargetIdentity(afterTree.files);

  const sessionDir = await mkdtemp(path.join(tmpdir(), "js-quality-harness-"));
  let cleaned = false;
  try {
    const changes = await computeChanges(sessionDir, beforeTree, afterTree);

    const assertWorktreeMatchesTarget = async () => {
      if (mode === "worktree") return;
      try {
        const currentWorktree = await captureWorktreeTree(realRepoRoot);
        const worktreeIdentity = computeTargetIdentity(currentWorktree.files);
        if (worktreeIdentity !== targetIdentity) {
          throw new HarnessError(
            "WORKTREE_MISMATCH",
            `working tree does not match target '${mode}'; typecheck requires a matching working tree`
          );
        }
      } catch (error) {
        if (error instanceof HarnessError && error.code === "WORKTREE_MISMATCH") throw error;
        throw new HarnessError(
          "WORKTREE_MISMATCH",
          `working tree cannot be verified against target '${mode}': ${error.message}`
        );
      }
    };

    const recheck = async () => {
      try {
        if (mode === "commit") {
          const currentTarget = await resolveCommit(realRepoRoot, targetCommit);
          if (currentTarget !== targetCommit) {
            throw new HarnessError("INPUT_CHANGED", "target commit revision changed during check execution");
          }
        }
        const currentAfter = await enumerateTarget();
        const currentIdentity = computeTargetIdentity(currentAfter.files);
        if (currentIdentity !== targetIdentity) {
          throw new HarnessError("INPUT_CHANGED", "target input changed during check execution");
        }
      } catch (error) {
        if (error instanceof HarnessError && error.code === "INPUT_CHANGED") throw error;
        throw new HarnessError("INPUT_CHANGED", `input changed or became unreadable during check execution: ${error.message}`);
      }
    };

    const cleanup = async () => {
      if (cleaned) return;
      try {
        await rm(sessionDir, { recursive: true, force: true });
        cleaned = true;
      } catch (error) {
        throw new HarnessError("CLEANUP_FAILED", `failed to remove disposable root ${sessionDir}: ${error.message}`);
      }
    };

    return {
      beforeFiles: beforeTree.files,
      afterFiles: afterTree.files,
      readBefore: createTreeReader(beforeTree),
      readAfter: createTreeReader(afterTree),
      changes,
      baseRevision,
      targetIdentity,
      repoRoot: realRepoRoot,
      root: sessionDir,
      policyHash: null,
      assertWorktreeMatchesTarget,
      recheck,
      cleanup,
    };
  } catch (error) {
    await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
