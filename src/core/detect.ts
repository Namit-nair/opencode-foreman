import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export type ProjectKind = "node" | "python" | "rust" | "go" | "java-maven" | "java-gradle" | "make" | "unknown";

export interface DetectedVerify {
  command: string;
  kind: ProjectKind;
  reason: string;
}

const NPM_PLACEHOLDER_TEST = /no test specified/i;

function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readText(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function nodeRunner(dir: string): string {
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  if (existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))) return "bun";
  return "npm";
}

function nodeVerify(dir: string): DetectedVerify | null {
  const pkg = readJson(join(dir, "package.json"));
  if (!pkg) return null;
  const scripts = (pkg.scripts ?? {}) as Record<string, string>;
  const runner = nodeRunner(dir);
  const invoke = (script: string) => (runner === "npm" ? `npm run ${script}` : `${runner} run ${script}`);

  const test = scripts.test;
  if (typeof test === "string" && test.trim().length > 0 && !NPM_PLACEHOLDER_TEST.test(test)) {
    return {
      command: runner === "npm" ? "npm test" : `${runner} test`,
      kind: "node",
      reason: "package.json has a real test script",
    };
  }
  for (const candidate of ["typecheck", "check", "lint", "build"]) {
    if (typeof scripts[candidate] === "string") {
      return { command: invoke(candidate), kind: "node", reason: `no test script; falling back to "${candidate}"` };
    }
  }
  return null;
}

function pythonVerify(dir: string): DetectedVerify | null {
  const pyproject = readText(join(dir, "pyproject.toml"));
  const hasPytestConfig =
    existsSync(join(dir, "pytest.ini")) ||
    existsSync(join(dir, "tox.ini")) ||
    existsSync(join(dir, "setup.cfg")) ||
    (pyproject !== null && /\[tool\.pytest/.test(pyproject));
  const hasTestDir = existsSync(join(dir, "tests")) || existsSync(join(dir, "test"));

  if (hasPytestConfig || (hasTestDir && (pyproject !== null || existsSync(join(dir, "setup.py"))))) {
    return { command: "pytest -q", kind: "python", reason: "pytest configuration or a tests directory is present" };
  }
  if (pyproject !== null || existsSync(join(dir, "requirements.txt"))) {
    try {
      const hasTestFile = readdirSync(dir).some((f) => /^test_.*\.py$/.test(f) || /_test\.py$/.test(f));
      if (hasTestFile) return { command: "pytest -q", kind: "python", reason: "test_*.py files found at project root" };
    } catch {
      return null;
    }
  }
  return null;
}

function makeVerify(dir: string): DetectedVerify | null {
  for (const name of ["Makefile", "makefile", "GNUmakefile"]) {
    const text = readText(join(dir, name));
    if (text === null) continue;
    if (/^test:/m.test(text)) return { command: "make test", kind: "make", reason: `${name} defines a test target` };
    if (/^check:/m.test(text)) return { command: "make check", kind: "make", reason: `${name} defines a check target` };
  }
  return null;
}

const DETECTORS: Array<(dir: string) => DetectedVerify | null> = [
  (dir) => (existsSync(join(dir, "Cargo.toml")) ? { command: "cargo test", kind: "rust", reason: "Cargo.toml present" } : null),
  (dir) => (existsSync(join(dir, "go.mod")) ? { command: "go test ./...", kind: "go", reason: "go.mod present" } : null),
  nodeVerify,
  pythonVerify,
  (dir) =>
    existsSync(join(dir, "pom.xml")) ? { command: "mvn -q test", kind: "java-maven", reason: "pom.xml present" } : null,
  (dir) =>
    existsSync(join(dir, "gradlew")) ? { command: "./gradlew test", kind: "java-gradle", reason: "gradle wrapper present" } : null,
  makeVerify,
];

/**
 * Best-effort guess at how this project proves itself correct, so a delegated run gets checked
 * against something real even when the caller didn't name a verify command. Never guesses a
 * command that could mutate state — everything here is a test/build/typecheck invocation.
 *
 * Returns null rather than a wrong guess: an unverified run reported honestly as `no_verify_ran`
 * is far better than a green tick from a command that never tested anything.
 */
export function inferVerifyCommand(dir: string): DetectedVerify | null {
  for (const detect of DETECTORS) {
    const found = detect(dir);
    if (found) return found;
  }
  return null;
}

export function detectProjectKind(dir: string): ProjectKind {
  return inferVerifyCommand(dir)?.kind ?? "unknown";
}
