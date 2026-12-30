import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { serialiseError } from "./report.mjs";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export function runCommand(cmd, args, { cwd, timeoutMs = 300_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;
    let stopped = false;
    let forceKill;
    let child;

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const stop = () => {
      if (stopped || !child) return;
      stopped = true;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, 1_000);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish({ status: null, signal: null, error: serialiseError(error), timedOut: false, overflow: false, stdout, stderr });
      return;
    }

    const append = (streamName) => (chunk) => {
      if (overflow) return;
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        overflow = true;
        stop();
        return;
      }
      if (streamName === "stdout") stdout += stdoutDecoder.write(chunk);
      else stderr += stderrDecoder.write(chunk);
    };

    child.stdout.on("data", append("stdout"));
    child.stderr.on("data", append("stderr"));

    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);

    child.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      finish({
        status: null,
        signal: null,
        error: serialiseError(error),
        timedOut,
        overflow,
        stdout: stdout + stdoutDecoder.end(),
        stderr: stderr + stderrDecoder.end(),
      });
    });

    child.on("close", (status, signal) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      finish({
        status,
        signal,
        error: null,
        timedOut,
        overflow,
        stdout: stdout + stdoutDecoder.end(),
        stderr: stderr + stderrDecoder.end(),
      });
    });
  });
}

export function runNodeScript(binPath, args, options) {
  return runCommand(process.execPath, [binPath, ...args], options);
}
