import spawnCross from "cross-spawn";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkDirAllowed } from "./guardrails.js";
import { isGitRepo } from "./git.js";
import { listFreeModels } from "./models.js";
import { getSessionDefaults } from "./models.js";
import { inferVerifyCommand } from "./detect.js";
import { inspectLock } from "./lock.js";
import type { DelegateConfig } from "./types.js";

export type CheckLevel = "ok" | "warn" | "fail";

export interface Check {
  name: string;
  level: CheckLevel;
  detail: string;
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  dir: string;
  checks: Check[];
}

function probe(command: string, args: string[]): { ok: boolean; output: string } {
  try {
    const res = spawnCross.sync(command, args, { encoding: "utf8", windowsHide: true, timeout: 20_000 });
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
    return { ok: res.status === 0, output: output.split("\n")[0] ?? "" };
  } catch {
    return { ok: false, output: "" };
  }
}

function checkNode(): Check {
  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  return major >= 18
    ? { name: "node", level: "ok", detail: `v${process.versions.node}` }
    : {
        name: "node",
        level: "fail",
        detail: `v${process.versions.node} is below the required v18`,
        fix: "upgrade Node to 18 or newer",
      };
}

function checkGit(): Check {
  const res = probe("git", ["--version"]);
  return res.ok
    ? { name: "git", level: "ok", detail: res.output }
    : {
        name: "git",
        level: "fail",
        detail: "git was not found on PATH",
        fix: "install git — every result is verified against a real git diff, so it is not optional",
      };
}

function checkOpenCode(): Check {
  const res = probe("opencode", ["--version"]);
  return res.ok
    ? { name: "opencode", level: "ok", detail: res.output || "installed" }
    : {
        name: "opencode",
        level: "fail",
        detail: "the opencode CLI was not found on PATH",
        fix: "install OpenCode (https://opencode.ai) and make sure `opencode` runs in this shell",
      };
}

function checkModels(): Check {
  let models: string[];
  try {
    models = listFreeModels().map((m) => m.id);
  } catch {
    return { name: "models", level: "fail", detail: "model discovery failed", fix: "check that `opencode models --pure` works" };
  }
  if (models.length === 0) {
    return {
      name: "models",
      level: "fail",
      detail: "no free models were discovered",
      fix: "confirm OpenCode is authenticated, or set OPENROUTER_API_KEY for openrouter/* models",
    };
  }
  return { name: "models", level: "ok", detail: `${models.length} free model(s) available, e.g. ${models.slice(0, 3).join(", ")}` };
}

function checkTargetDir(dir: string, config: DelegateConfig): Check {
  const allowed = checkDirAllowed(dir, config.allowedRoot);
  if (!allowed.ok) {
    return { name: "target-dir", level: "fail", detail: allowed.reason ?? "directory not allowed", fix: "point --dir at a project subdirectory" };
  }
  if (!existsSync(dir)) {
    return { name: "target-dir", level: "fail", detail: `${dir} does not exist` };
  }
  if (!isGitRepo(dir)) {
    return {
      name: "target-dir",
      level: "warn",
      detail: `${dir} is not a git repository yet`,
      fix: "it will be git-initialised on first run; checkpoints and revert only protect work from that point on",
    };
  }
  return { name: "target-dir", level: "ok", detail: `${dir} is a git repository` };
}

function checkSessionModel(dir: string): Check {
  const defaults = getSessionDefaults(dir);
  return defaults.model
    ? { name: "session-model", level: "ok", detail: `${defaults.model}${defaults.agent ? ` / ${defaults.agent}` : ""}` }
    : {
        name: "session-model",
        level: "warn",
        detail: "no default model chosen for this directory",
        fix: "run `opencode-foreman set-model <id> --dir <dir>`, or pass model on each call",
      };
}

function checkVerify(dir: string, config: DelegateConfig): Check {
  if (config.verify) return { name: "verify", level: "ok", detail: `configured: ${config.verify}` };
  if (!config.autoVerify) {
    return {
      name: "verify",
      level: "warn",
      detail: "autoVerify is off and no verify command is configured",
      fix: "runs will report no_verify_ran — pass verify per call or set one in config",
    };
  }
  const inferred = inferVerifyCommand(dir);
  return inferred
    ? { name: "verify", level: "ok", detail: `inferred: ${inferred.command} (${inferred.reason})` }
    : {
        name: "verify",
        level: "warn",
        detail: "no verify command configured and none could be inferred",
        fix: "set `verify` in .opencode-foreman.json so results are checked against a real run",
      };
}

function checkLock(dir: string): Check {
  const holder = inspectLock(dir);
  return holder
    ? {
        name: "lock",
        level: "warn",
        detail: `a run is holding the lock (pid ${holder.pid}, since ${holder.startedAt})`,
        fix: "wait for it to finish, or delete .opencode-foreman/run.lock if the process is gone",
      }
    : { name: "lock", level: "ok", detail: "no active run" };
}

function checkOpenCodeConfig(dir: string): Check {
  const path = join(dir, "opencode.json");
  if (!existsSync(path)) {
    return { name: "guardrails", level: "ok", detail: "opencode.json will be created with the deny list on first run" };
  }
  return { name: "guardrails", level: "ok", detail: "opencode.json present; deny list is merged in on every run" };
}

/**
 * Everything this tool depends on lives outside the process — the opencode binary, git, model
 * availability, a chosen model, a verify command. When one of those is missing the failure surfaces
 * much later as an empty diff or a hung run, which reads like a bug in the tool. This checks them
 * up front and says which one is wrong.
 */
export function runDoctor(dir: string, config: DelegateConfig): DoctorReport {
  const checks: Check[] = [
    checkNode(),
    checkGit(),
    checkOpenCode(),
    checkModels(),
    checkTargetDir(dir, config),
    checkSessionModel(dir),
    checkVerify(dir, config),
    checkOpenCodeConfig(dir),
    checkLock(dir),
  ];
  return { ok: checks.every((c) => c.level !== "fail"), dir, checks };
}
