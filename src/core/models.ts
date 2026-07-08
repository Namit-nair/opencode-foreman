import spawnCross from "cross-spawn";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelInfo, AgentInfo, SessionDefaults } from "./types.js";

const FREE_MODEL_RE = /-free$/i;

export function listModels(): ModelInfo[] {
  const res = spawnCross.sync("opencode", ["models", "--pure"], { encoding: "utf8", windowsHide: true });
  const lines = (res.stdout ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const models: ModelInfo[] = [];
  for (const line of lines) {
    const slash = line.indexOf("/");
    if (slash === -1) continue;
    const provider = line.slice(0, slash);
    const modelPart = line.slice(slash + 1);
    const free = FREE_MODEL_RE.test(modelPart) || modelPart.includes(":free");
    models.push({ id: line, provider, free });
  }
  return models;
}

export function listFreeModels(): ModelInfo[] {
  return listModels().filter((m) => m.free);
}

/**
 * Ordered, deduped list of models to try: the resolved primary model first, then configured
 * preferences, then whatever other free models are currently discovered — so a hung/rate-limited
 * model can be transparently routed around instead of just failing the whole delegation. Capped
 * by the caller (config.maxModelFallbacks) since discovery can return many models.
 */
export function buildFallbackChain(primary: string, preferredModels: string[]): string[] {
  const chain = [primary];
  for (const m of preferredModels) if (!chain.includes(m)) chain.push(m);
  for (const m of listFreeModels().map((m) => m.id)) if (!chain.includes(m)) chain.push(m);
  return chain;
}

// opencode's own internal-use agents (context compaction, session summaries/titles) — not
// meaningful choices for a delegated coding task, so excluded from what we surface.
const INTERNAL_AGENTS = new Set(["compaction", "summary", "title"]);

export function listAgents(): AgentInfo[] {
  const res = spawnCross.sync("opencode", ["agent", "list", "--pure"], { encoding: "utf8", windowsHide: true });
  const lines = (res.stdout ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const agents: AgentInfo[] = [];
  const re = /^(\S+)\s+\((primary|subagent)\)$/;
  for (const line of lines) {
    const m = re.exec(line);
    if (m && !INTERNAL_AGENTS.has(m[1]!)) agents.push({ name: m[1]!, kind: m[2] as "primary" | "subagent" });
  }
  return agents;
}

const inMemoryDefaults = new Map<string, SessionDefaults>();

function stateFile(scopeDir: string): string {
  return join(scopeDir, ".opencode-foreman", "session.json");
}

function readPersisted(scopeDir: string): SessionDefaults | null {
  const file = stateFile(scopeDir);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SessionDefaults;
  } catch {
    return null;
  }
}

function persist(scopeDir: string, defaults: SessionDefaults): void {
  const dir = join(scopeDir, ".opencode-foreman");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(stateFile(scopeDir), JSON.stringify(defaults, null, 2), "utf8");
}

/** Session defaults are scoped per target directory: in-memory for the current process, falling back to a persisted file so a fresh CLI invocation picks up the last choice. */
export function getSessionDefaults(scopeDir: string): SessionDefaults {
  const cached = inMemoryDefaults.get(scopeDir);
  if (cached) return cached;
  const persisted = readPersisted(scopeDir) ?? {};
  inMemoryDefaults.set(scopeDir, persisted);
  return persisted;
}

export function setSessionDefaults(scopeDir: string, patch: SessionDefaults): SessionDefaults {
  const merged = { ...getSessionDefaults(scopeDir), ...patch };
  inMemoryDefaults.set(scopeDir, merged);
  persist(scopeDir, merged);
  return merged;
}
