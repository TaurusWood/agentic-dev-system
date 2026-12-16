import { Linter } from "eslint";

const globLinter = new Linter({ configType: "flat", cwd: "/harness-virtual-root" });

/**
 * Evaluate whether a repo-relative POSIX path matches ESLint flat-config `files` and `ignores`.
 * Delegates matching to locked ESLint 10.13.0 rather than maintaining a separate glob matcher.
 */
export function matchesEslintGlobs(relPath, files, ignores = []) {
  const config = ignores.length > 0 ? [{ files, ignores, rules: {} }] : [{ files, rules: {} }];
  const messages = globLinter.verify("", config, relPath);
  return !messages.some(
    (msg) =>
      msg.ruleId === null &&
      msg.line === 0 &&
      typeof msg.message === "string" &&
      msg.message.startsWith("No matching configuration found for ")
  );
}
