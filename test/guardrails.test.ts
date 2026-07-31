import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { checkDirAllowed, ensureGuardrails, scrubSecrets } from "../src/core/guardrails.js";

test("refuses filesystem roots and the bare home directory", () => {
  assert.equal(checkDirAllowed(homedir()).ok, false);
  if (process.platform !== "win32") {
    assert.equal(checkDirAllowed("/").ok, false);
    assert.equal(checkDirAllowed("/etc").ok, false);
  }
});

test("confines directories to allowedRoot", () => {
  const root = mkdtempSync(join(tmpdir(), "foreman-root-"));
  const inside = join(root, "project");
  const outside = mkdtempSync(join(tmpdir(), "foreman-other-"));

  assert.equal(checkDirAllowed(inside, root).ok, true);
  assert.equal(checkDirAllowed(outside, root).ok, false);

  // A sibling sharing a name prefix must not pass as being inside the root.
  assert.equal(checkDirAllowed(`${root}-evil`, root).ok, false);

  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test("scrubs known key shapes and explicitly supplied secrets", () => {
  const text = "token sk-or-v1-abcdefghijklmnopqrstuvwxyz012345 and ghp_abcdefghijklmnopqrstuvwxyz01 plus hunter2secret";
  const out = scrubSecrets(text, ["hunter2secret"]);
  assert.ok(!out.includes("sk-or-v1-abcdefghijklmnopqrstuvwxyz012345"));
  assert.ok(!out.includes("ghp_abcdefghijklmnopqrstuvwxyz01"));
  assert.ok(!out.includes("hunter2secret"));
  assert.ok(out.includes("***REDACTED***"));
});

test("ignores short secret values that would redact everything", () => {
  assert.equal(scrubSecrets("a normal sentence", ["a"]), "a normal sentence");
});

test("merges the deny list into an existing opencode.json without clobbering it", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-guard-"));
  writeFileSync(
    join(dir, "opencode.json"),
    JSON.stringify({ model: "keep-me", permission: { bash: { "ls *": "allow" }, doom_loop: "deny" } }),
    "utf8",
  );

  ensureGuardrails(dir, ["rm -rf /*"]);
  const config = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));

  assert.equal(config.model, "keep-me", "unrelated user settings survive");
  assert.equal(config.permission.bash["ls *"], "allow", "existing bash rules survive");
  assert.equal(config.permission.bash["rm -rf /*"], "deny", "deny rules are applied");
  assert.equal(config.permission.doom_loop, "deny", "a user's own doom_loop choice is respected");
  assert.equal(config.permission.external_directory, "deny", "confinement is enforced");

  rmSync(dir, { recursive: true, force: true });
});

test("defaults doom_loop to allow so the worker can iterate", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-guard2-"));
  ensureGuardrails(dir, ["sudo *"]);
  const config = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
  assert.equal(config.permission.doom_loop, "allow");
  assert.equal(config.permission.bash["sudo *"], "deny");
  rmSync(dir, { recursive: true, force: true });
});
