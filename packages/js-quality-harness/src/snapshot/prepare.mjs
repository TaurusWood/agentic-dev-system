import { spawn } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { HarnessError } from "../result.mjs";

const REQUIRED_PNPM_VERSION = "10.6.5";
const REQUIRED_TS_VERSION = "5.5.4";

const DISALLOWED_NPMRC_KEYS = new Set([
  "modules-dir",
  "virtual-store-dir",
  "store-dir",
  "shared-workspace-lockfile",
  "lockfile-dir",
  "enable-modules-dir",
  "node-linker",
]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function runPnpm(packageRoot, args) {
  return new Promise((resolve) => {
    const child = spawn("pnpm", args, {
      cwd: packageRoot,
      env: {
        ...process.env,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        COREPACK_ENABLE_NETWORK: "0",
        NODE_DISABLE_COMPILE_CACHE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      resolve({ status: null, signal: null, error, stdout, stderr });
    });
    child.on("close", (status, signal) => {
      resolve({ status, signal, error: null, stdout, stderr });
    });
  });
}

function findUnsupportedSpecifier(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("workspace:") || trimmed.startsWith("link:") || trimmed.startsWith("file:")) {
      return trimmed;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findUnsupportedSpecifier(item);
      if (hit) return hit;
    }
    return null;
  }
  if (isPlainObject(value)) {
    for (const nested of Object.values(value)) {
      const hit = findUnsupportedSpecifier(nested);
      if (hit) return hit;
    }
  }
  return null;
}

async function validateSupportedLayout(ctx) {
  for (const forbidden of ["pnpm-workspace.yaml", ".pnpmfile.cjs", "pnpmfile.js", ".pnpmfile.mjs"]) {
    if ((await ctx.readAfter(forbidden)) !== null) {
      throw new HarnessError("UNSUPPORTED_DEPENDENCY_LAYOUT", `unsupported pnpm layout file in snapshot: ${forbidden}`);
    }
  }

  const npmrcBytes = await ctx.readAfter(".npmrc");
  if (npmrcBytes !== null) {
    const lines = npmrcBytes.toString("utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith(";")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      if (DISALLOWED_NPMRC_KEYS.has(key)) {
        throw new HarnessError("UNSUPPORTED_DEPENDENCY_LAYOUT", `unsupported .npmrc setting in snapshot: ${key}`);
      }
    }
  }

  const pkgBytes = await ctx.readAfter("package.json");
  if (pkgBytes === null) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", "package.json is missing from captured snapshot");
  }
  let pkg;
  try {
    pkg = JSON.parse(pkgBytes.toString("utf8"));
  } catch (error) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `invalid package.json in snapshot: ${error.message}`);
  }
  if (!isPlainObject(pkg)) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", "package.json must be a JSON object");
  }

  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "resolutions", "overrides"]) {
    const hit = findUnsupportedSpecifier(pkg[field]);
    if (hit) {
      throw new HarnessError("UNSUPPORTED_DEPENDENCY_LAYOUT", `unsupported dependency specifier in ${field}: ${hit}`);
    }
  }
  if (isPlainObject(pkg.pnpm)) {
    const hit = findUnsupportedSpecifier(pkg.pnpm.overrides);
    if (hit) {
      throw new HarnessError("UNSUPPORTED_DEPENDENCY_LAYOUT", `unsupported dependency specifier in pnpm.overrides: ${hit}`);
    }
  }

  if (pkg.packageManager !== undefined) {
    if (
      typeof pkg.packageManager !== "string" ||
      (pkg.packageManager !== `pnpm@${REQUIRED_PNPM_VERSION}` && !pkg.packageManager.startsWith(`pnpm@${REQUIRED_PNPM_VERSION}+`))
    ) {
      throw new HarnessError(
        "DEPENDENCY_PREPARATION_FAILED",
        `consumer packageManager must be pnpm@${REQUIRED_PNPM_VERSION}, received ${String(pkg.packageManager)}`
      );
    }
  }

  const lockBytes = await ctx.readAfter("pnpm-lock.yaml");
  if (lockBytes === null) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", "pnpm-lock.yaml is missing from captured snapshot");
  }

  return { pkgBytes, lockBytes };
}

async function assertConfinedModuleFile(realNodeModules, filePath, label) {
  let stats;
  try {
    stats = await lstat(filePath);
  } catch {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `${label} is missing in isolated node_modules`);
  }
  if (stats.isDirectory()) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `${label} must be a file`);
  }
  const resolved = await realpath(filePath);
  if (!resolved.startsWith(realNodeModules + path.sep)) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `${label} resolved outside isolated node_modules: ${resolved}`);
  }
  return resolved;
}

export async function prepareOfflineDependencies(ctx, { packageRoot }) {
  const { pkgBytes, lockBytes } = await validateSupportedLayout(ctx);

  const versionResult = await runPnpm(packageRoot, ["--version"]);
  if (versionResult.error || versionResult.signal || versionResult.status !== 0) {
    throw new HarnessError(
      "DEPENDENCY_PREPARATION_FAILED",
      `failed to invoke pnpm: ${versionResult.error?.message || versionResult.stderr.trim() || `status=${versionResult.status}`}`
    );
  }
  if (versionResult.stdout.trim() !== REQUIRED_PNPM_VERSION) {
    throw new HarnessError(
      "DEPENDENCY_PREPARATION_FAILED",
      `pnpm version must be ${REQUIRED_PNPM_VERSION}, found ${versionResult.stdout.trim()}`
    );
  }

  const installResult = await runPnpm(packageRoot, [
    "--dir",
    ctx.root,
    "install",
    "--frozen-lockfile",
    "--offline",
    "--ignore-scripts",
  ]);
  if (installResult.error || installResult.signal || installResult.status !== 0) {
    const details = installResult.error?.message || installResult.stderr.trim() || installResult.stdout.trim();
    throw new HarnessError(
      "DEPENDENCY_PREPARATION_FAILED",
      `offline pnpm install failed (status=${installResult.status}, signal=${installResult.signal}): ${details}`
    );
  }

  for (const [relPath, expectedBytes] of [["package.json", pkgBytes], ["pnpm-lock.yaml", lockBytes]]) {
    const absPath = path.join(ctx.root, relPath);
    const stats = await lstat(absPath).catch(() => null);
    if (!stats || !stats.isFile() || stats.isSymbolicLink()) {
      throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `${relPath} is missing or altered in disposable root`);
    }
    const actualBytes = await readFile(absPath);
    if (!actualBytes.equals(expectedBytes)) {
      throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `${relPath} was modified during offline dependency preparation`);
    }
  }

  const realRoot = await realpath(ctx.root);
  const realNodeModules = path.join(realRoot, "node_modules");
  const tsPkgPath = await assertConfinedModuleFile(
    realNodeModules,
    path.join(realRoot, "node_modules", "typescript", "package.json"),
    "typescript/package.json"
  );
  await assertConfinedModuleFile(
    realNodeModules,
    path.join(realRoot, "node_modules", "typescript", "lib", "typescript.js"),
    "typescript/lib/typescript.js"
  );
  await assertConfinedModuleFile(
    realNodeModules,
    path.join(realRoot, "node_modules", "typescript", "bin", "tsc"),
    "typescript/bin/tsc"
  );

  let tsManifest;
  try {
    tsManifest = JSON.parse(await readFile(tsPkgPath, "utf8"));
  } catch (error) {
    throw new HarnessError("DEPENDENCY_PREPARATION_FAILED", `invalid consumer typescript/package.json: ${error.message}`);
  }
  if (!isPlainObject(tsManifest) || tsManifest.version !== REQUIRED_TS_VERSION) {
    throw new HarnessError(
      "DEPENDENCY_PREPARATION_FAILED",
      `consumer TypeScript must be ${REQUIRED_TS_VERSION}, found ${String(tsManifest?.version)}`
    );
  }
}
