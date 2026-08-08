import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";

type PermissionAction = "allow" | "ask" | "deny";
type PermissionRules = Record<string, PermissionAction>;

interface OpenCodeJson {
  $schema?: string;
  permission?: {
    bash?: PermissionAction | PermissionRules;
    doom_loop?: PermissionAction;
    external_directory?: PermissionAction | PermissionRules;
    [category: string]: unknown;
  };
  [key: string]: unknown;
}

const WIN_DANGEROUS_ROOTS = [/^[A-Za-z]:\\$/, /^[A-Za-z]:\\Windows(\\|$)/i, /^[A-Za-z]:\\Program Files/i];
const POSIX_DANGEROUS_ROOTS = new Set(["/", "/etc", "/usr", "/bin", "/sbin", "/System", "/Library", "/boot"]);

export interface DirCheckResult {
  ok: boolean;
  reason?: string;
}

/** Rejects filesystem/system roots, the bare home directory, and anything outside allowedRoot. */
export function checkDirAllowed(dir: string, allowedRoot?: string): DirCheckResult {
  const abs = resolve(dir);

  if (process.platform === "win32") {
    for (const re of WIN_DANGEROUS_ROOTS) {
      if (re.test(abs)) return { ok: false, reason: `refusing to operate on system path ${abs}` };
    }
  } else if (POSIX_DANGEROUS_ROOTS.has(abs)) {
    return { ok: false, reason: `refusing to operate on system path ${abs}` };
  }

  if (resolve(homedir()) === abs) {
    return { ok: false, reason: `refusing to operate directly on the home directory ${abs}; use a subdirectory` };
  }

  if (allowedRoot) {
    const rootAbs = resolve(allowedRoot);
    if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) {
      return { ok: false, reason: `${abs} is outside the allowed root ${rootAbs}` };
    }
  }

  return { ok: true };
}

function normalizeBashRules(existing: OpenCodeJson["permission"]): PermissionRules {
  const bash = existing?.bash;
  if (typeof bash === "string") return { "*": bash };
  if (bash && typeof bash === "object") return { ...bash };
  return { "*": "ask" };
}

/**
 * Ensures the target dir's opencode.json has our safety rules applied, merging
 * with (never clobbering) whatever the user already has there. New deny keys
 * are appended after any pre-existing rules so they win under OpenCode's
 * "last matching rule wins" semantics; --dangerously-skip-permissions only skips
 * "ask" prompts, so these "deny" entries hold even under it.
 *
 * Guardrail philosophy — like a real foreman: enforce SITE SAFETY, don't dictate
 * METHOD. So the dangerous-command deny-list and directory confinement
 * (external_directory) are hard limits, but doom_loop defaults to "allow" — the
 * worker is trusted to iterate its own way (retry, backtrack, try a different
 * approach) without OpenCode hard-stopping it mid-process. Runaway iteration is
 * still bounded from the outside by our wall-clock timeout, no-output watchdog,
 * and the cross-attempt no-progress/oscillation detection — non-invasive control,
 * not micromanagement. (A pre-existing doom_loop value in the user's config is
 * respected.)
 */
export function ensureGuardrails(dir: string, denyBashPatterns: string[]): void {
  const path = join(dir, "opencode.json");
  let config: OpenCodeJson = {};
  if (existsSync(path)) {
    try {
      config = JSON.parse(readFileSync(path, "utf8")) as OpenCodeJson;
    } catch {
      config = {};
    }
  }

  const existingPermission = typeof config.permission === "object" ? config.permission : undefined;
  const bashRules = normalizeBashRules(existingPermission);
  for (const pattern of denyBashPatterns) {
    bashRules[pattern] = "deny";
  }

  config.permission = {
    ...existingPermission,
    bash: bashRules,
    // Method, not safety: let the worker iterate freely; our outer bounds catch true runaways.
    doom_loop: existingPermission?.doom_loop ?? "allow",
    external_directory: existingPermission?.external_directory === "allow"
      ? existingPermission.external_directory
      : "deny",
  };
  if (!config.$schema) config.$schema = "https://opencode.ai/config.json";

  writeFileSync(path, JSON.stringify(config, null, 2), "utf8");
}

const SECRET_PATTERNS: RegExp[] = [
  /sk-or-v1-[A-Za-z0-9]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /gho_[A-Za-z0-9]{20,}/g,
  /ctx7sk-[A-Za-z0-9-]{10,}/g,
];

/** Redacts known API-key shapes and any explicitly-provided secret values from captured text. */
export function scrubSecrets(text: string, knownSecrets: Array<string | undefined>): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("***REDACTED***");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "***REDACTED***");
  }
  return out;
}
