import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { DelegateConfig } from "./types.js";

export const DEFAULT_DENY_LIST = [
  "rm -rf /*",
  "rm -rf ~*",
  "rm -rf .",
  "rm -rf ..",
  "* | sh",
  "* | bash",
  "curl * | sh",
  "curl * | bash",
  "wget * | sh",
  "wget * | bash",
  "git push*",
  "git push --force*",
  "npm publish*",
  "yarn publish*",
  "pnpm publish*",
  "sudo *",
  "mkfs*",
  "diskpart*",
  "format *",
  "shutdown*",
  "reboot*",
  ":(){ :|:& };:",
];

const DEFAULT_CONFIG: DelegateConfig = {
  // Generous by design: a hung process is caught by noOutputTimeoutMs (true silence), so the hard
  // cap only needs to bound a genuinely long — but still productive — high-reasoning, multi-step run.
  timeoutMs: 20 * 60 * 1000,
  // The model legitimately goes SILENT while it reasons/iterates (OpenCode's "thinking" phase emits
  // nothing to stdout until it resolves). Killing during that silence disables the model and defeats
  // the whole tool, so this watchdog only fires after a long stretch of TRUE silence — not the tens
  // of seconds a single reasoning step can take. Tool calls in between reset it, so it only trips on
  // a process that has actually stopped making progress. Dial down per-project if you want faster
  // hang detection at the cost of cutting long thoughts short.
  noOutputTimeoutMs: 5 * 60 * 1000,
  maxAttempts: 3,
  maxModelFallbacks: 2,
  // Retries multiply spend: maxAttempts x maxModelFallbacks is up to 6 runs of a high-reasoning
  // model on one task. Free models report zero cost, so the token ceiling is the one that actually
  // bites there; the USD ceiling matters once a paid openrouter/* model is in the fallback chain.
  maxCostUsd: 0,
  maxTokensPerTask: 0,
  diffTruncateLines: 200,
  // The whole point of the tool is that results are checked against something real. A caller who
  // forgets `verify` otherwise gets an unverified "done" — so fall back to the project's own test
  // command when we can identify one, and report honestly (verify.source) that we guessed.
  autoVerify: true,
  denyList: DEFAULT_DENY_LIST,
  defaultAgent: "build",
  // High reasoning effort by default for every delegated task: first-try success is unlikely for a
  // free model, and giving it room to think up front beats correcting it after. Reduce per call with
  // the `variant` arg (e.g. "minimal") for trivial mechanical edits where deliberation is wasted.
  defaultVariant: "high",
  pure: true,
  // deepseek-v4-flash-free is a solid default for general dev/file-editing work; listed first
  // so it's the top suggestion when a model hasn't been chosen yet, and the first fallback
  // model tried if the caller's chosen model isn't set.
  preferredModels: ["opencode/deepseek-v4-flash-free"],
};

function userConfigDir(): string {
  return join(homedir(), ".opencode-foreman");
}

function userConfigPath(): string {
  return join(userConfigDir(), "config.json");
}

function projectConfigPath(dir: string): string {
  return join(dir, ".opencode-foreman.json");
}

function readJsonIfExists(path: string): Partial<DelegateConfig> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Partial<DelegateConfig>;
  } catch {
    return {};
  }
}

export function loadConfig(projectDir?: string): DelegateConfig {
  const user = readJsonIfExists(userConfigPath());
  const project = projectDir ? readJsonIfExists(projectConfigPath(projectDir)) : {};
  return {
    ...DEFAULT_CONFIG,
    ...user,
    ...project,
    denyList: [
      ...DEFAULT_CONFIG.denyList,
      ...(user.denyList ?? []),
      ...(project.denyList ?? []),
    ],
  };
}

export function saveUserConfig(patch: Partial<DelegateConfig>): void {
  const dir = userConfigDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const current = readJsonIfExists(userConfigPath());
  const merged = { ...current, ...patch };
  writeFileSync(userConfigPath(), JSON.stringify(merged, null, 2), "utf8");
}
