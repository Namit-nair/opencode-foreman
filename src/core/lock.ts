import { existsSync, mkdirSync, openSync, closeSync, writeSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
  label: string;
}

export class LockBusyError extends Error {
  constructor(public readonly holder: LockInfo) {
    super(
      `another opencode-foreman run is already active in this directory (pid ${holder.pid}, started ${holder.startedAt}, task: ${holder.label})`,
    );
    this.name = "LockBusyError";
  }
}

function lockPath(dir: string): string {
  return join(dir, ".opencode-foreman", "run.lock");
}

function readLock(dir: string): LockInfo | null {
  try {
    return JSON.parse(readFileSync(lockPath(dir), "utf8")) as LockInfo;
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A lock is stale if its owner is gone, or if it is older than the caller's own hard timeout —
 * a run that outlives the timeout that was supposed to kill it has, one way or another, stopped
 * being a run we should wait on.
 */
function isStale(holder: LockInfo, staleAfterMs: number): boolean {
  if (!processAlive(holder.pid)) return true;
  const age = Date.now() - Date.parse(holder.startedAt);
  return Number.isFinite(age) && age > staleAfterMs;
}

function acquire(dir: string, label: string, staleAfterMs: number): void {
  const stateDir = join(dir, ".opencode-foreman");
  if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });

  const info: LockInfo = {
    pid: process.pid,
    host: process.env.HOSTNAME ?? "local",
    startedAt: new Date().toISOString(),
    label,
  };

  try {
    // "wx" fails if the file exists — the exclusivity is the filesystem's, not a check-then-write
    // race of our own.
    const fd = openSync(lockPath(dir), "wx");
    try {
      writeSync(fd, JSON.stringify(info, null, 2));
    } finally {
      closeSync(fd);
    }
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }

  const holder = readLock(dir);
  if (holder && !isStale(holder, staleAfterMs)) throw new LockBusyError(holder);

  try {
    unlinkSync(lockPath(dir));
  } catch {
    // Someone else cleared it first; the retry below settles who wins.
  }
  const fd = openSync(lockPath(dir), "wx");
  try {
    writeSync(fd, JSON.stringify(info, null, 2));
  } finally {
    closeSync(fd);
  }
}

function release(dir: string): void {
  const holder = readLock(dir);
  if (holder && holder.pid !== process.pid) return;
  try {
    unlinkSync(lockPath(dir));
  } catch {
    // Already released.
  }
}

/**
 * Serializes work against a directory. Two concurrent delegations in one repo would interleave
 * their git checkpoints, so each would diff against the other's writes and report changes it did
 * not make — and a revert would roll back both. Nothing prevented that: the MCP server and the CLI
 * can be pointed at the same directory at the same time, and a client may issue overlapping calls.
 */
export async function withDirLock<T>(dir: string, label: string, staleAfterMs: number, fn: () => Promise<T>): Promise<T> {
  acquire(dir, label, staleAfterMs);
  try {
    return await fn();
  } finally {
    release(dir);
  }
}

export function inspectLock(dir: string): LockInfo | null {
  return existsSync(lockPath(dir)) ? readLock(dir) : null;
}
