import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import spawnCross from "cross-spawn";
import { ensureRepo, isGitRepo, snapshot, diffNameStatus, diffNumstat, diffFileStats, revertToSnapshot } from "../src/core/git.js";

function newRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "foreman-git-"));
  ensureRepo(dir);
  for (const args of [
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test"],
    ["config", "core.autocrlf", "false"],
    ["commit", "--allow-empty", "-m", "root"],
  ]) {
    spawnCross.sync("git", ["-C", dir, ...args], { encoding: "utf8" });
  }
  return dir;
}

test("ensureRepo initialises a directory that is not yet a repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-init-"));
  assert.equal(isGitRepo(dir), false);
  ensureRepo(dir);
  assert.equal(isGitRepo(dir), true);
  rmSync(dir, { recursive: true, force: true });
});

test("snapshot captures untracked files without touching HEAD or the index", () => {
  const dir = newRepo();
  const headBefore = spawnCross.sync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const statusBefore = spawnCross.sync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }).stdout;

  writeFileSync(join(dir, "untracked.txt"), "new file\n", "utf8");
  const snap = snapshot(dir, "checkpoint");

  const headAfter = spawnCross.sync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const statusAfter = spawnCross.sync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" }).stdout;

  assert.equal(headAfter, headBefore, "HEAD must not move");
  assert.notEqual(statusAfter, statusBefore, "the file is still untracked in the real index");
  assert.match(snap.commit, /^[0-9a-f]{40}$/);

  rmSync(dir, { recursive: true, force: true });
});

test("diff reporting reflects what actually changed on disk", () => {
  const dir = newRepo();
  writeFileSync(join(dir, "keep.txt"), "one\ntwo\nthree\n", "utf8");
  const before = snapshot(dir, "before");

  writeFileSync(join(dir, "keep.txt"), "one\ntwo\nthree\nfour\n", "utf8");
  writeFileSync(join(dir, "added.txt"), "brand new\n", "utf8");
  const after = snapshot(dir, "after");

  const names = diffNameStatus(dir, before.commit, after.commit);
  assert.deepEqual(names.map((n) => n.path).sort(), ["added.txt", "keep.txt"]);
  assert.equal(names.find((n) => n.path === "added.txt")?.status, "A");

  const stats = diffNumstat(dir, before.commit, after.commit);
  assert.equal(stats.filesChanged, 2);
  assert.equal(stats.additions, 2);
  assert.equal(stats.deletions, 0);

  const perFile = diffFileStats(dir, before.commit, after.commit);
  assert.equal(perFile.length, 2);
  assert.equal(perFile.find((f) => f.path === "keep.txt")?.additions, 1);
  assert.equal(perFile.every((f) => f.binary === false), true);

  rmSync(dir, { recursive: true, force: true });
});

test("revert restores modified files, deletes new ones and resurrects deleted ones", () => {
  const dir = newRepo();
  writeFileSync(join(dir, "original.txt"), "original content\n", "utf8");
  writeFileSync(join(dir, "doomed.txt"), "delete me later\n", "utf8");
  const checkpoint = snapshot(dir, "checkpoint");

  writeFileSync(join(dir, "original.txt"), "the agent rewrote this\n", "utf8");
  writeFileSync(join(dir, "invented.txt"), "the agent invented this\n", "utf8");
  unlinkSync(join(dir, "doomed.txt"));
  const current = snapshot(dir, "current");

  revertToSnapshot(dir, checkpoint.commit, current.commit);

  assert.equal(readFileSync(join(dir, "original.txt"), "utf8"), "original content\n");
  assert.equal(existsSync(join(dir, "invented.txt")), false, "files created after the checkpoint are removed");
  assert.equal(existsSync(join(dir, "doomed.txt")), true, "files deleted after the checkpoint come back");

  rmSync(dir, { recursive: true, force: true });
});

test("binary files are flagged rather than counted as zero-line edits", () => {
  const dir = newRepo();
  const before = snapshot(dir, "before");
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 0, 255, 0]));
  const after = snapshot(dir, "after");

  const perFile = diffFileStats(dir, before.commit, after.commit);
  assert.equal(perFile.length, 1);
  assert.equal(perFile[0]!.binary, true);

  rmSync(dir, { recursive: true, force: true });
});
