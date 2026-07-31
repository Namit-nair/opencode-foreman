import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRun, readHistory, summarizeHistory, bundleToRecord, type RunRecord } from "../src/core/history.js";
import type { DelegateBundle } from "../src/core/types.js";

function record(over: Partial<RunRecord> = {}): RunRecord {
  return {
    at: new Date().toISOString(),
    sessionId: "ses_1",
    task: "do the thing",
    model: "free/model-a",
    agent: "build",
    attempt: 1,
    ok: true,
    stopReason: "verify_passed",
    filesChanged: 2,
    additions: 10,
    deletions: 3,
    verifyCommand: "npm test",
    verifyExitCode: 0,
    tokens: 1000,
    cost: 0.5,
    durationMs: 1234,
    ...over,
  };
}

test("aggregates totals and breaks them down per model and stop reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-hist-"));
  recordRun(dir, record());
  recordRun(dir, record({ ok: false, stopReason: "timeout", model: "free/model-b", cost: 0.25, tokens: 500 }));
  recordRun(dir, record({ ok: false, stopReason: "timeout", model: "free/model-b", cost: 0.25, tokens: 500 }));

  const summary = summarizeHistory(dir);
  assert.equal(summary.runs, 3);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 2);
  assert.equal(summary.totalCost, 1);
  assert.equal(summary.totalTokens, 2000);

  const worst = summary.byModel.find((m) => m.model === "free/model-b");
  assert.equal(worst?.runs, 2);
  assert.equal(worst?.succeeded, 0, "a model that never lands a change is visible");
  assert.equal(summary.byStopReason[0]?.stopReason, "timeout");

  rmSync(dir, { recursive: true, force: true });
});

test("readHistory returns the most recent runs and respects the limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-hist2-"));
  for (let i = 0; i < 5; i += 1) recordRun(dir, record({ task: `task ${i}` }));
  const recent = readHistory(dir, 2);
  assert.deepEqual(recent.map((r) => r.task), ["task 3", "task 4"]);
  rmSync(dir, { recursive: true, force: true });
});

test("a corrupt line does not discard the rest of the history", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-hist3-"));
  recordRun(dir, record({ task: "good one" }));
  mkdirSync(join(dir, ".opencode-foreman"), { recursive: true });
  appendFileSync(join(dir, ".opencode-foreman", "runs.jsonl"), "{ this is not json\n", "utf8");
  recordRun(dir, record({ task: "good two" }));

  assert.deepEqual(readHistory(dir).map((r) => r.task), ["good one", "good two"]);
  rmSync(dir, { recursive: true, force: true });
});

test("missing history reads as empty rather than throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-hist4-"));
  assert.deepEqual(readHistory(dir), []);
  assert.equal(summarizeHistory(dir).runs, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("long task text is truncated in the record", () => {
  const bundle = { sessionId: "s", model: "m", agent: "build", attempt: 1, ok: true, stopReason: null,
    diffStats: { filesChanged: 0, additions: 0, deletions: 0 }, verify: null, tokens: null, cost: null } as unknown as DelegateBundle;
  const rec = bundleToRecord(bundle, { task: "x".repeat(500), durationMs: 1 });
  assert.ok(rec.task.length < 400);
  assert.ok(rec.task.endsWith("…"));
});
