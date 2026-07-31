import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBundle, type BuildBundleInput } from "../src/core/bundle.js";
import type { ParsedRunResult, VerifyResult } from "../src/core/types.js";

function runResult(over: Partial<ParsedRunResult> = {}): ParsedRunResult {
  return {
    sessionId: "ses_1",
    finalText: "all done",
    toolCalls: [],
    changedFiles: [],
    raw: [],
    parseErrors: [],
    timedOut: false,
    noOutputTimedOut: false,
    exitCode: 0,
    ...over,
  };
}

function verify(over: Partial<VerifyResult> = {}): VerifyResult {
  return { ran: true, command: "npm test", source: "explicit", exitCode: 0, outputTail: "", timedOut: false, ...over };
}

function build(over: Partial<BuildBundleInput> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "foreman-bundle-"));
  const bundle = buildBundle({
    dir,
    runResult: runResult(),
    verify: verify(),
    changedFiles: [],
    fileStats: [],
    diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
    fullDiff: "",
    attempt: 1,
    model: "free/model-a",
    agent: "build",
    stopReason: "verify_passed",
    diffTruncateLines: 5,
    knownSecrets: [],
    ...over,
  });
  rmSync(dir, { recursive: true, force: true });
  return bundle;
}

test("warns when the agent claims a write that git cannot see", () => {
  const bundle = build({
    runResult: runResult({ toolCalls: [{ tool: "write", status: "completed" }] }),
    changedFiles: [],
  });
  assert.ok(bundle.warnings.some((w) => /no actual changes on disk/.test(w)));
});

test("does not warn when a claimed write matches a real diff", () => {
  const bundle = build({
    runResult: runResult({ toolCalls: [{ tool: "write", status: "completed" }] }),
    changedFiles: [{ status: "M", path: "src/a.ts" }],
  });
  assert.equal(bundle.warnings.some((w) => /no actual changes on disk/.test(w)), false);
});

test("flags edits to tooling the verify command runs through", () => {
  const bundle = build({ changedFiles: [{ status: "M", path: "package.json" }] });
  assert.ok(bundle.warnings.some((w) => /may not be fully trustworthy/.test(w)));
});

test("flags a pass from an inferred verify command", () => {
  const bundle = build({ verify: verify({ source: "inferred", command: "npm run build" }) });
  assert.ok(bundle.warnings.some((w) => /inferred from the project layout/.test(w)));
});

test("an explicit verify pass carries no inference warning", () => {
  assert.equal(build().warnings.some((w) => /inferred/.test(w)), false);
});

test("a failing verify makes the bundle not ok", () => {
  assert.equal(build({ verify: verify({ exitCode: 1 }) }).ok, false);
});

test("a timed-out run is never ok even if verify passed", () => {
  assert.equal(build({ runResult: runResult({ timedOut: true }) }).ok, false);
});

test("truncates the diff and points at the full copy", () => {
  const bundle = build({ fullDiff: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") });
  assert.ok(bundle.diffTruncated.includes("more lines omitted"));
  assert.ok(bundle.diffFullHandle, "the full diff is written out for retrieval");
});

test("redacts secrets from the summary and the diff", () => {
  const bundle = build({
    runResult: runResult({ finalText: "used key sk-or-v1-abcdefghijklmnopqrstuvwxyz012345" }),
    fullDiff: "+const k = 'sk-or-v1-abcdefghijklmnopqrstuvwxyz012345'",
  });
  assert.ok(!bundle.summary?.includes("sk-or-v1-abcdef"));
  assert.ok(!bundle.diffTruncated.includes("sk-or-v1-abcdef"));
});

test("reports cumulative spend alongside the final attempt's usage", () => {
  const bundle = build({ attempt: 3 });
  assert.equal(bundle.spend.attempts, 3);
});
