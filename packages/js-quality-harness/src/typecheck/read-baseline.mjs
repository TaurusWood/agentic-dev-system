import path from "node:path";
import { readFile } from "node:fs/promises";

function normaliseRelative(value) {
  const normalised = value.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalised || path.posix.isAbsolute(normalised) || normalised.split("/").includes("..")) {
    throw new Error("baseline path must stay within the disposable root");
  }
  return normalised;
}

export async function readBaseline(root, baseline) {
  if (baseline === null) return new Set();
  if (typeof baseline !== "string") throw new Error("baseline must be a relative path or null");
  const relative = normaliseRelative(baseline);
  let text;
  try {
    text = await readFile(path.join(root, relative), "utf8");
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
