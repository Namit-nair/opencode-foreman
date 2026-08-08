import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRunArgs } from "../src/core/runner.js";

const base = {
  dir: "/tmp/project",
  message: "do the thing",
  pure: true,
  timeoutMs: 1000,
  noOutputTimeoutMs: 500,
  env: {},
};

test("always runs non-interactively with JSON output", () => {
  const args = buildRunArgs({ ...base });
  assert.ok(
    args.includes("--dangerously-skip-permissions"),
    "no TTY is attached, so permission prompts would hang forever",
  );
  assert.deepEqual(args.slice(0, 4), ["run", "do the thing", "--format", "json"]);
});

test("passes model, agent and variant through when set", () => {
  const args = buildRunArgs({ ...base, model: "free/model-a", agent: "build", variant: "high" });
  assert.equal(args[args.indexOf("--model") + 1], "free/model-a");
  assert.equal(args[args.indexOf("--agent") + 1], "build");
  assert.equal(args[args.indexOf("--variant") + 1], "high");
});

test("omits optional flags entirely when unset", () => {
  const args = buildRunArgs({ ...base, pure: false });
  for (const flag of ["--model", "--agent", "--variant", "--session", "--fork", "--title", "--pure"]) {
    assert.equal(args.includes(flag), false, `${flag} should not appear`);
  }
});

test("resumes an existing session when a session id is given", () => {
  const args = buildRunArgs({ ...base, sessionId: "ses_abc", fork: true });
  assert.equal(args[args.indexOf("--session") + 1], "ses_abc");
  assert.ok(args.includes("--fork"));
});

test("the task message is passed as a single argv entry, not shell-interpolated", () => {
  const nasty = 'fix "the thing"; rm -rf / && echo $(whoami)';
  const args = buildRunArgs({ ...base, message: nasty });
  assert.equal(args[1], nasty, "the message stays one argument, so shell metacharacters are inert");
});
