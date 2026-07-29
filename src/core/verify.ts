import { exec } from "node:child_process";
import type { VerifyResult } from "./types.js";

/**
 * Runs the caller-supplied verify command (e.g. "npm test") through the shell,
 * since it's meant to support the same syntax a user would type in a terminal
 * (chaining, env vars, etc.). Unlike the OpenCode invocation, this command is
 * authored by the user/Claude, not by the delegated agent, so shell execution
 * here is a trusted boundary, not an injection risk.
 */
export function runVerify(
  dir: string,
  command: string | undefined,
  timeoutMs: number,
  tailLines: number,
  source: VerifyResult["source"] = "explicit",
): Promise<VerifyResult> {
  if (!command) {
    return Promise.resolve({ ran: false, exitCode: null, outputTail: "", timedOut: false });
  }
  return new Promise((resolve) => {
    exec(
      command,
      { cwd: dir, timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const combined = `${stdout}\n${stderr}`.trim();
        const lines = combined.split("\n");
        const tail = lines.slice(-tailLines).join("\n");
        const timedOut = Boolean(error && (error as NodeJS.ErrnoException & { killed?: boolean }).killed);
        const exitCode = error ? (typeof error.code === "number" ? error.code : null) : 0;
        resolve({
          ran: true,
          command,
          source,
          exitCode,
          outputTail: tail,
          timedOut,
        });
      },
    );
  });
}
