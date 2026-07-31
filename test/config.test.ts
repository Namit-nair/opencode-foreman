import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, DEFAULT_DENY_LIST } from "../src/core/config.js";

test("project config overrides the built-in defaults", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-cfg-"));
  writeFileSync(join(dir, ".opencode-foreman.json"), JSON.stringify({ maxAttempts: 7, verify: "make check" }), "utf8");

  const config = loadConfig(dir);
  assert.equal(config.maxAttempts, 7);
  assert.equal(config.verify, "make check");
  assert.equal(config.defaultAgent, "build", "unspecified keys keep their defaults");

  rmSync(dir, { recursive: true, force: true });
});

test("a project deny list extends the built-in one rather than replacing it", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-cfg2-"));
  writeFileSync(join(dir, ".opencode-foreman.json"), JSON.stringify({ denyList: ["terraform apply*"] }), "utf8");

  const config = loadConfig(dir);
  assert.ok(config.denyList.includes("terraform apply*"), "the project's own rule is applied");
  for (const builtin of DEFAULT_DENY_LIST) {
    assert.ok(config.denyList.includes(builtin), `built-in rule ${builtin} must survive`);
  }

  rmSync(dir, { recursive: true, force: true });
});

test("malformed project config falls back to defaults instead of throwing", () => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-cfg3-"));
  writeFileSync(join(dir, ".opencode-foreman.json"), "{ not valid json", "utf8");

  const config = loadConfig(dir);
  assert.equal(config.defaultAgent, "build");
  assert.ok(config.denyList.length > 0);

  rmSync(dir, { recursive: true, force: true });
});

test("safety-relevant defaults are what the documentation claims", () => {
  const config = loadConfig();
  assert.equal(config.pure, true);
  assert.equal(config.autoVerify, true);
  assert.equal(config.defaultVariant, "high");
  assert.equal(config.maxCostUsd, 0, "budgets are opt-in so existing behaviour is unchanged");
  assert.ok(config.noOutputTimeoutMs >= 60_000, "the watchdog must not kill a model mid-thought");
});
