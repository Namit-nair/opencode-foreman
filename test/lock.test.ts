import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirLock, inspectLock, LockBusyError } from "../src/core/lock.js";

const MINUTE = 60_000;

test("a second delegation in the same directory is refused while the first holds the lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-lock-"));
  let inner: unknown = null;

  await withDirLock(dir, "first task", MINUTE, async () => {
    assert.ok(inspectLock(dir), "the lock is visible while held");
    inner = await withDirLock(dir, "second task", MINUTE, async () => "should not run").catch((e) => e);
  });

  assert.ok(inner instanceof LockBusyError);
  assert.match((inner as Error).message, /first task/);
  rmSync(dir, { recursive: true, force: true });
});

test("the lock is released even when the delegation throws", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-lock2-"));
  await assert.rejects(withDirLock(dir, "boom", MINUTE, async () => {
    throw new Error("run failed");
  }));
  assert.equal(inspectLock(dir), null, "a failed run must not wedge the directory");
  rmSync(dir, { recursive: true, force: true });
});

test("a lock owned by a dead process is reclaimed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-lock3-"));
  mkdirSync(join(dir, ".opencode-foreman"), { recursive: true });
  writeFileSync(
    join(dir, ".opencode-foreman", "run.lock"),
    JSON.stringify({ pid: 999_999, host: "gone", startedAt: new Date().toISOString(), label: "orphan" }),
    "utf8",
  );

  const ran = await withDirLock(dir, "new task", MINUTE, async () => true);
  assert.equal(ran, true);
  rmSync(dir, { recursive: true, force: true });
});

test("a lock older than the run timeout is treated as stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-lock4-"));
  mkdirSync(join(dir, ".opencode-foreman"), { recursive: true });
  writeFileSync(
    join(dir, ".opencode-foreman", "run.lock"),
    JSON.stringify({
      pid: process.pid,
      host: "local",
      startedAt: new Date(Date.now() - 10 * MINUTE).toISOString(),
      label: "ancient",
    }),
    "utf8",
  );

  const ran = await withDirLock(dir, "new task", MINUTE, async () => true);
  assert.equal(ran, true, "a run that outlived its own timeout should not block forever");
  rmSync(dir, { recursive: true, force: true });
});

test("the lock file is cleaned up on success", async () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-lock5-"));
  await withDirLock(dir, "task", MINUTE, async () => "done");
  assert.equal(existsSync(join(dir, ".opencode-foreman", "run.lock")), false);
  rmSync(dir, { recursive: true, force: true });
});
