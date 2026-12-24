import { Linter } from "eslint";

const globLinter = new Linter({ configType: "flat", cwd: "/harness-virtual-root" });

const PROBE_PLUGIN = "__harness_glob_probe";
const PROBE_RULE = `${PROBE_PLUGIN}/match`;

const probePlugin = {
  rules: {
    match: {
      create(context) {
        return {
          Program(node) {
            context.report({ node, message: "matched" });
          },
        };
      },
    },
  },
};

/**
 * Evaluate whether a repo-relative POSIX path matches ESLint flat-config `files` and `ignores`.
 * Delegates matching to locked ESLint 10.13.0 via a sentinel probe rule so unmatched `.js`/`.mjs`/`.cjs`
 * paths (which still match ESLint's built-in default JS config) return `false`.
 */
export function matchesEslintGlobs(relPath, files, ignores = []) {
  const entry = {
    files,
    plugins: { [PROBE_PLUGIN]: probePlugin },
    rules: { [PROBE_RULE]: "error" },
  };
  if (ignores.length > 0) {
    entry.ignores = ignores;
  }
  const messages = globLinter.verify("", [entry], relPath);
  return messages.some((msg) => msg.ruleId === PROBE_RULE);
}
