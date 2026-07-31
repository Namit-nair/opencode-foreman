import { test } from "node:test";
import assert from "node:assert/strict";
import { EventStreamParser } from "../src/core/events.js";

function evt(part: Record<string, unknown>, sessionID = "ses_1") {
  return JSON.stringify({ type: "part", timestamp: 0, sessionID, part });
}

test("reassembles events split across chunk boundaries", () => {
  const parser = new EventStreamParser();
  const line = evt({ type: "text", id: "p1", text: "hello world" });
  parser.feed(line.slice(0, 10));
  parser.feed(`${line.slice(10)}\n`);
  parser.end();

  const result = parser.result({ timedOut: false, noOutputTimedOut: false, exitCode: 0 });
  assert.equal(result.finalText, "hello world");
  assert.equal(result.parseErrors.length, 0);
});

test("flushes a trailing line that never got a newline", () => {
  const parser = new EventStreamParser();
  parser.feed(evt({ type: "text", id: "p1", text: "tail" }));
  parser.end();
  assert.equal(parser.result({ timedOut: false, noOutputTimedOut: false, exitCode: 0 }).finalText, "tail");
});

test("records only completed write-like tools as changed files", () => {
  const parser = new EventStreamParser();
  parser.feed(
    [
      evt({ type: "tool", id: "1", tool: "read", state: { status: "completed", input: { filePath: "a.ts" } } }),
      evt({ type: "tool", id: "2", tool: "grep", state: { status: "completed", input: { path: "b.ts" } } }),
      evt({ type: "tool", id: "3", tool: "edit", state: { status: "error", input: { filePath: "c.ts" } } }),
      evt({ type: "tool", id: "4", tool: "write", state: { status: "completed", input: { filePath: "d.ts" } } }),
      "",
    ].join("\n"),
  );
  parser.end();

  const result = parser.result({ timedOut: false, noOutputTimedOut: false, exitCode: 0 });
  assert.deepEqual(result.changedFiles, ["d.ts"]);
  assert.equal(result.toolCalls.length, 4);
});

test("captures the session id and survives malformed lines", () => {
  const parser = new EventStreamParser();
  parser.feed(`not json at all\n${evt({ type: "text", id: "p1", text: "ok" }, "ses_abc")}\n`);
  parser.end();

  const result = parser.result({ timedOut: false, noOutputTimedOut: false, exitCode: 0 });
  assert.equal(result.sessionId, "ses_abc");
  assert.equal(result.parseErrors.length, 1);
  assert.equal(result.finalText, "ok");
});
