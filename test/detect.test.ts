import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inferVerifyCommand, detectProjectKind } from "../src/core/detect.js";

function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "foreman-detect-"));
  for (const [name, content] of Object.entries(files)) {
    const full = join(dir, name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("prefers a real npm test script", () => {
  const dir = scratch({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
  assert.equal(inferVerifyCommand(dir)?.command, "npm test");
  rmSync(dir, { recursive: true, force: true });
});

test("rejects the npm placeholder test script and falls back", () => {
  const dir = scratch({
    "package.json": JSON.stringify({
      scripts: { test: 'echo "Error: no test specified" && exit 1', typecheck: "tsc --noEmit" },
    }),
  });
  assert.equal(inferVerifyCommand(dir)?.command, "npm run typecheck");
  rmSync(dir, { recursive: true, force: true });
});

test("uses the lockfile to pick the package runner", () => {
  const dir = scratch({
    "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    "pnpm-lock.yaml": "",
  });
  assert.equal(inferVerifyCommand(dir)?.command, "pnpm test");
  rmSync(dir, { recursive: true, force: true });
});

test("detects cargo, go and maven projects", () => {
  const rust = scratch({ "Cargo.toml": "[package]" });
  assert.equal(inferVerifyCommand(rust)?.command, "cargo test");
  assert.equal(detectProjectKind(rust), "rust");

  const go = scratch({ "go.mod": "module x" });
  assert.equal(inferVerifyCommand(go)?.command, "go test ./...");

  const maven = scratch({ "pom.xml": "<project/>" });
  assert.equal(inferVerifyCommand(maven)?.command, "mvn -q test");

  for (const d of [rust, go, maven]) rmSync(d, { recursive: true, force: true });
});

test("detects pytest from config or a tests directory", () => {
  const dir = scratch({ "pyproject.toml": "[tool.pytest.ini_options]\n" });
  assert.equal(inferVerifyCommand(dir)?.command, "pytest -q");
  rmSync(dir, { recursive: true, force: true });
});

test("only accepts a Makefile that actually defines a test target", () => {
  const withTest = scratch({ Makefile: "build:\n\tcc x.c\ntest:\n\t./run\n" });
  assert.equal(inferVerifyCommand(withTest)?.command, "make test");

  const without = scratch({ Makefile: "build:\n\tcc x.c\n" });
  assert.equal(inferVerifyCommand(without), null);

  for (const d of [withTest, without]) rmSync(d, { recursive: true, force: true });
});

test("returns null rather than guessing for an unrecognised project", () => {
  const dir = scratch({ "README.md": "# hi" });
  assert.equal(inferVerifyCommand(dir), null);
  assert.equal(detectProjectKind(dir), "unknown");
  rmSync(dir, { recursive: true, force: true });
});
