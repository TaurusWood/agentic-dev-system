import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { HarnessError } from "./report.mjs";

export function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== "..");
}

export function validateRelativePath(value, label = "path") {
  if (typeof value !== "string" || !value.trim()) {
    throw new HarnessError("INVALID_ARGUMENT", `${label} must be a non-empty relative path`);
  }
  if (path.isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
    throw new HarnessError("INVALID_ARGUMENT", `${label} must be relative to the repository root`);
  }
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalised || normalised === "." || normalised.split("/").includes("..")) {
    throw new HarnessError("INVALID_ARGUMENT", `${label} must stay within the repository root`);
  }
  return normalised;
}

export async function assertConfinedPath(realRoot, relativeOrAbs, label) {
  const resolved = await realpath(path.resolve(realRoot, relativeOrAbs));
  if (!isInside(realRoot, resolved)) {
    throw new HarnessError("CONFIG_ERROR", `${label} resolves outside the repository root`);
  }
  return resolved;
}

async function exists(targetPath) {
  try {
    await lstat(targetPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

export async function detectInstallHint(realRoot, packageName) {
  try {
    const pkgRaw = await readFile(path.join(realRoot, "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw);
    const manager = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : "";
    if (manager === "pnpm" || manager === "yarn" || manager === "bun" || manager === "npm") {
      return `Install repository dependencies with '${manager} install' (missing '${packageName}'). Harness never auto-installs packages.`;
    }
  } catch {
    // Fall back to lockfile detection below.
  }

  if (await exists(path.join(realRoot, "pnpm-lock.yaml"))) {
    return `Install repository dependencies with 'pnpm install' (missing '${packageName}'). Harness never auto-installs packages.`;
  }
  if (await exists(path.join(realRoot, "yarn.lock"))) {
    return `Install repository dependencies with 'yarn install' (missing '${packageName}'). Harness never auto-installs packages.`;
  }
  if (await exists(path.join(realRoot, "bun.lockb")) || await exists(path.join(realRoot, "bun.lock"))) {
    return `Install repository dependencies with 'bun install' (missing '${packageName}'). Harness never auto-installs packages.`;
  }
  if (await exists(path.join(realRoot, "package-lock.json"))) {
    return `Install repository dependencies with 'npm install' (missing '${packageName}'). Harness never auto-installs packages.`;
  }
  return `Install '${packageName}' in the consumer repository using its package manager. Harness never auto-installs packages.`;
}

function resolveBinEntry(manifest, packageName) {
  if (typeof manifest?.bin === "string" && manifest.bin.trim()) {
    return manifest.bin;
  }
  if (manifest?.bin && typeof manifest.bin === "object") {
    const preferred = packageName === "typescript" ? "tsc" : packageName;
    if (typeof manifest.bin[preferred] === "string" && manifest.bin[preferred].trim()) {
      return manifest.bin[preferred];
    }
  }
  return null;
}

export async function resolveConsumerTool({ realRoot, startDir = realRoot, packageName, fallbackBin }) {
  let dir = isInside(realRoot, startDir) ? startDir : realRoot;
  let packageDir = null;

  while (isInside(realRoot, dir)) {
    const candidate = path.join(dir, "node_modules", packageName);
    if (await exists(candidate)) {
      packageDir = await assertConfinedPath(realRoot, candidate, `consumer package '${packageName}'`);
      break;
    }
    if (dir === realRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (!packageDir) {
    const hint = await detectInstallHint(realRoot, packageName);
    throw new HarnessError(
      "MISSING_DEPENDENCY",
      `consumer repository is missing '${packageName}' in node_modules`,
      hint
    );
  }

  const pkgJsonPath = await assertConfinedPath(
    realRoot,
    path.join(packageDir, "package.json"),
    `${packageName} package.json`
  );

  let manifest;
  try {
    manifest = JSON.parse(await readFile(pkgJsonPath, "utf8"));
  } catch (error) {
    throw new HarnessError(
      "MISSING_DEPENDENCY",
      `invalid ${packageName} package.json: ${error.message}`,
      await detectInstallHint(realRoot, packageName)
    );
  }

  if (manifest?.name !== packageName || typeof manifest?.version !== "string" || !manifest.version.trim()) {
    throw new HarnessError(
      "MISSING_DEPENDENCY",
      `${packageName} package.json must declare name '${packageName}' and a non-empty version`
    );
  }

  const binRel = resolveBinEntry(manifest, packageName) ?? fallbackBin;
  const binPath = await assertConfinedPath(
    realRoot,
    path.join(packageDir, binRel),
    `${packageName} CLI binary`
  );
  const binStats = await stat(binPath);
  if (!binStats.isFile()) {
    throw new HarnessError("MISSING_DEPENDENCY", `${packageName} CLI binary is not a file: ${binPath}`);
  }

  return {
    name: packageName,
    version: manifest.version,
    packageDir,
    binPath,
  };
}
