import spawnCross from "cross-spawn";
import { existsSync, unlinkSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runGit(dir: string, args: string[], extraEnv?: NodeJS.ProcessEnv): GitResult {
  const res = spawnCross.sync("git", ["-C", dir, ...args], {
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    status: res.status,
    stdout: (res.stdout ?? "").toString(),
    stderr: (res.stderr ?? "").toString(),
  };
}

export function isGitRepo(dir: string): boolean {
  const res = runGit(dir, ["rev-parse", "--is-inside-work-tree"]);
  return res.status === 0 && res.stdout.trim() === "true";
}

export function ensureRepo(dir: string): void {
  if (isGitRepo(dir)) return;
  const res = runGit(dir, ["init"]);
  if (res.status !== 0) {
    throw new Error(`git init failed in ${dir}: ${res.stderr}`);
  }
}

function currentHead(dir: string): string | null {
  const res = runGit(dir, ["rev-parse", "HEAD"]);
  if (res.status !== 0) return null;
  return res.stdout.trim();
}

export interface Snapshot {
  commit: string;
  ref: string;
}

/**
 * Snapshots the full working tree (tracked + untracked, respecting .gitignore)
 * into a dangling commit via a throwaway index, without touching the user's
 * real index, HEAD, or branch.
 */
export function snapshot(dir: string, label: string): Snapshot {
  const indexFile = join(tmpdir(), `opencode-foreman-index-${randomBytes(8).toString("hex")}`);
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    const add = runGit(dir, ["add", "-A"], env);
    if (add.status !== 0) throw new Error(`git add failed: ${add.stderr}`);

    const writeTree = runGit(dir, ["write-tree"], env);
    if (writeTree.status !== 0) throw new Error(`git write-tree failed: ${writeTree.stderr}`);
    const tree = writeTree.stdout.trim();

    const parent = currentHead(dir);
    const commitArgs = ["commit-tree", tree, "-m", label];
    if (parent) commitArgs.push("-p", parent);
    const commitTree = runGit(dir, commitArgs, env);
    if (commitTree.status !== 0) throw new Error(`git commit-tree failed: ${commitTree.stderr}`);
    const commit = commitTree.stdout.trim();

    const ref = `refs/opencode-foreman/${label}-${Date.now()}-${randomBytes(3).toString("hex")}`;
    const updateRef = runGit(dir, ["update-ref", ref, commit]);
    if (updateRef.status !== 0) throw new Error(`git update-ref failed: ${updateRef.stderr}`);

    return { commit, ref };
  } finally {
    if (existsSync(indexFile)) unlinkSync(indexFile);
  }
}

export function diffText(dir: string, fromCommit: string, toCommit: string): string {
  const res = runGit(dir, ["diff", fromCommit, toCommit]);
  return res.stdout;
}

export interface ChangedFile {
  status: string;
  path: string;
}

export function diffNameStatus(dir: string, fromCommit: string, toCommit: string): ChangedFile[] {
  const res = runGit(dir, ["diff", "--name-status", fromCommit, toCommit]);
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [status, ...rest] = line.split("\t");
      return { status: status ?? "?", path: rest.join("\t") };
    });
}

export interface FileDiffStat {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * Per-file +/- counts joined with the name-status letter, so a bundle can show *where* the churn
 * landed without the caller having to pull the whole diff. Same ground-truth source as diffNumstat
 * — git, not the agent's self-report.
 */
export function diffFileStats(dir: string, fromCommit: string, toCommit: string): FileDiffStat[] {
  const statusByPath = new Map<string, string>();
  for (const entry of diffNameStatus(dir, fromCommit, toCommit)) {
    statusByPath.set(entry.path, entry.status);
  }

  const res = runGit(dir, ["diff", "--numstat", fromCommit, toCommit]);
  const stats: FileDiffStat[] = [];
  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const [add, del, ...pathParts] = trimmed.split("\t");
    const path = pathParts.join("\t");
    if (!path) continue;
    const binary = add === "-" || del === "-";
    stats.push({
      path,
      status: statusByPath.get(path) ?? "M",
      additions: binary ? 0 : Number.parseInt(add ?? "0", 10) || 0,
      deletions: binary ? 0 : Number.parseInt(del ?? "0", 10) || 0,
      binary,
    });
  }
  return stats.sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions));
}

/** Objective +/- line counts per file, independent of anything the agent claims about its own work. */
export function diffNumstat(dir: string, fromCommit: string, toCommit: string): { filesChanged: number; additions: number; deletions: number } {
  const res = runGit(dir, ["diff", "--numstat", fromCommit, toCommit]);
  const lines = res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    const [add, del] = line.split("\t");
    // binary files report "-" instead of a number; treat as 0 rather than NaN
    additions += Number.parseInt(add ?? "0", 10) || 0;
    deletions += Number.parseInt(del ?? "0", 10) || 0;
  }
  return { filesChanged: lines.length, additions, deletions };
}

/**
 * Restores tracked file contents to the checkpoint snapshot and deletes any
 * files that were newly added since the checkpoint. Rejects paths that would
 * escape `dir`.
 */
export function revertToSnapshot(dir: string, checkpointCommit: string, currentCommit: string): void {
  const checkout = runGit(dir, ["checkout", checkpointCommit, "--", "."]);
  if (checkout.status !== 0) {
    throw new Error(`git checkout failed during revert: ${checkout.stderr}`);
  }

  const changed = diffNameStatus(dir, checkpointCommit, currentCommit);
  for (const entry of changed) {
    if (entry.status !== "A") continue;
    const abs = join(dir, entry.path);
    const rel = relative(dir, abs);
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    if (existsSync(abs)) unlinkSync(abs);
  }
}
