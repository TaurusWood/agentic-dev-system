export class HarnessError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HarnessError";
    this.code = code;
  }
}

export function serialiseError(error) {
  if (!error) return null;
  return {
    name: error.name || "Error",
    message: String(error.message || error),
    code: error.code == null ? null : String(error.code),
    stack: error.stack == null ? null : String(error.stack),
  };
}

export function toolError(code, message, scope = null) {
  return {
    kind: "tool-error",
    code,
    rule: null,
    message,
    path: null,
    range: null,
    scope,
    metric: null,
  };
}

export function typeDiagnostic({ code, message, path, line, column, scope }) {
  return {
    kind: "violation",
    code: `TS${code}`,
    rule: null,
    message,
    path,
    range: {
      start: { line, column },
      end: { line, column },
    },
    scope,
    metric: null,
  };
}

export function resultOutcome(diagnostics) {
  if (diagnostics.some((diagnostic) => diagnostic.kind === "tool-error")) return "tool-error";
  return diagnostics.length === 0 ? "pass" : "violation";
}
