import spawn from "cross-spawn";
import { EventStreamParser } from "./events.js";
import type { ParsedRunResult, RunTarget } from "./types.js";

export interface RunnerOptions extends RunTarget {
  message: string;
  pure: boolean;
}

export function buildRunArgs(opts: RunnerOptions): string[] {
  // --dangerously-skip-permissions is unconditional, not a caller option: OpenCode has no
  // non-interactive mode that doesn't require explicit permission-granting, and with no TTY
  // attached an unanswered permission prompt would just hang forever (the same class of
  // problem as the stdin hang below). Guardrails (deny list, doom_loop, external_directory)
  // hold even with permission prompts skipped. (OpenCode CLI renamed this flag from --auto
  // at some point; 1.17.10 only recognizes --dangerously-skip-permissions.)
  const args: string[] = ["run", opts.message, "--format", "json", "--dangerously-skip-permissions"];
  if (opts.pure) args.push("--pure");
  if (opts.model) args.push("--model", opts.model);
  if (opts.agent) args.push("--agent", opts.agent);
  if (opts.variant) args.push("--variant", opts.variant);
  if (opts.sessionId) args.push("--session", opts.sessionId);
  if (opts.fork) args.push("--fork");
  if (opts.title) args.push("--title", opts.title);
  if (opts.dir) args.push("--dir", opts.dir);
  return args;
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // process already gone
      }
    }
  }
}

export function runOpenCode(opts: RunnerOptions): Promise<ParsedRunResult> {
  return new Promise((resolve) => {
    const args = buildRunArgs(opts);
    const parser = new EventStreamParser();

    let timedOut = false;
    let noOutputTimedOut = false;
    let settled = false;

    const child = spawn("opencode", args, {
      cwd: opts.dir,
      env: opts.env,
      detached: process.platform !== "win32",
      windowsHide: true,
      // Explicitly close stdin: with it left as an unfed pipe (the default), OpenCode
      // appears to block waiting on it as soon as a permission/tool-call decision comes
      // up, even with permission prompts skipped — trivial no-tool-call prompts return instantly, but any
      // task requiring a real file write hangs indefinitely until stdin is closed.
      stdio: ["ignore", "pipe", "pipe"],
    });

    const hardTimer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, opts.timeoutMs);

    let noOutputTimer = setTimeout(onNoOutput, opts.noOutputTimeoutMs);

    function resetNoOutputTimer(): void {
      clearTimeout(noOutputTimer);
      noOutputTimer = setTimeout(onNoOutput, opts.noOutputTimeoutMs);
    }

    function onNoOutput(): void {
      noOutputTimedOut = true;
      if (child.pid) killTree(child.pid);
    }

    function finish(exitCode: number | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(noOutputTimer);
      parser.end();
      resolve(parser.result({ timedOut, noOutputTimedOut, exitCode }));
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      resetNoOutputTimer();
      parser.feed(chunk.toString("utf8"));
    });

    child.stderr?.on("data", () => {
      resetNoOutputTimer();
    });

    child.on("close", (code) => finish(code));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(noOutputTimer);
      parser.end();
      const result = parser.result({ timedOut, noOutputTimedOut, exitCode: null });
      result.parseErrors.push(`spawn error: ${err.message}`);
      resolve(result);
    });
  });
}
