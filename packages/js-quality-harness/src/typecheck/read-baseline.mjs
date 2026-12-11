import path from "node:path";
import { realpath } from "node:fs/promises";

function normaliseRelative(value) {
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalised || path.posix.isAbsolute(normalised) || normalised.split("/").includes("..")) {
    throw new Error("baseline path must stay within the disposable root");
  }
  return normalised;
}

export async function readBaseline(root, baseline, readAfter) {
  if (baseline === null) return new Set();
  if (typeof baseline !== "string") throw new Error("baseline must be a relative path or null");
  const relative = normaliseRelative(baseline);
  let text;
  try {
    const realRoot = await realpath(root);
    const resolved = await realpath(path.join(realRoot, relative));
    if (!inside(realRoot, resolved)) throw new Error("baseline resolves outside the disposable root");
    const bytes = await readAfter(relative);
    if (bytes === null) throw new Error("baseline is absent from the captured input");
    text = Buffer.from(bytes).toString("utf8");
  } catch (error) {
    throw new Error(`cannot read baseline ${relative}: ${error.message}`);
  }
  const entries = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(.*?)\(line ([1-9]\d*)\): TS(\d+)$/.exec(line);
    if (!match) throw new Error(`invalid baseline entry: ${line}`);
    const file = normaliseRelative(match[1]);
    if (/\.json$/i.test(file)) throw new Error(`baseline must not contain configuration file: ${file}`);
    entries.add(`${file}(line ${match[2]}): TS${match[3]}`);
  }
  return entries;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}
