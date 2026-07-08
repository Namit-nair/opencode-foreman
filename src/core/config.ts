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
  timeoutMs: 10 * 60 * 1000,
  noOutputTimeoutMs: 90 * 1000,
  maxAttempts: 3,
  diffTruncateLines: 200,
  denyList: DEFAULT_DENY_LIST,
  defaultAgent: "build",
  pure: true,
  preferredModels: [],
};

function userConfigDir(): string {
  return join(homedir(), ".opencode-delegate");
}

function userConfigPath(): string {
  return join(userConfigDir(), "config.json");
}

function projectConfigPath(dir: string): string {
  return join(dir, ".opencode-delegate.json");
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
