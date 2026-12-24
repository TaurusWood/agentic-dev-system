import { spawn } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { serialiseError } from "../result.mjs";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export async function runTsc(root, argv, timeoutMs, tscBin = path.join(root, "node_modules/typescript/bin/tsc")) {
  const launcher = tscBin;
  const command = [...argv, "--pretty", "false", "--locale", "en"];
  return new Promise((resolve) => {
    let stdout = ""; let stderr = ""; let bytes = 0; let overflow = false; let timedOut = false; let settled = false;
    const stdoutDecoder = new StringDecoder("utf8"); const stderrDecoder = new StringDecoder("utf8");
    let child;
    let forceKill;
    let stopped = false;
    const stop = () => {
      if (stopped || !child) return;
      stopped = true;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 1_000);
    };
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    try {
      child = spawn(process.execPath, [launcher, ...command], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish({ argv: command, status: null, signal: null, error: serialiseError(error), timedOut: false, stdout, stderr, overflow: false }); return;
    }
    const append = (name) => (chunk) => {
      if (overflow) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) { overflow = true; stop(); return; }
      if (name === "stdout") stdout += stdoutDecoder.write(chunk); else stderr += stderrDecoder.write(chunk);
    };
    child.stdout.on("data", append("stdout")); child.stderr.on("data", append("stderr"));
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); clearTimeout(forceKill); finish({ argv: command, status: null, signal: null, error: serialiseError(error), timedOut, stdout: stdout + stdoutDecoder.end(), stderr: stderr + stderrDecoder.end(), overflow }); });
    child.on("close", (status, signal) => { clearTimeout(timer); clearTimeout(forceKill); finish({ argv: command, status, signal, error: null, timedOut, stdout: stdout + stdoutDecoder.end(), stderr: stderr + stderrDecoder.end(), overflow }); });
  });
}
