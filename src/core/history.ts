import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DelegateBundle } from "./types.js";

export interface RunRecord {
  at: string;
  sessionId: string | null;
  task: string;
  model: string | null;
  agent: string | null;
  attempt: number;
  ok: boolean;
  stopReason: DelegateBundle["stopReason"];
  filesChanged: number;
  additions: number;
  deletions: number;
  verifyCommand: string | null;
  verifyExitCode: number | null;
  tokens: number | null;
  cost: number | null;
  durationMs: number;
}

export interface HistorySummary {
  runs: number;
  succeeded: number;
  failed: number;
  totalCost: number;
  totalTokens: number;
  totalFilesChanged: number;
  totalAdditions: number;
  totalDeletions: number;
  totalDurationMs: number;
  byModel: Array<{ model: string; runs: number; succeeded: number; cost: number; tokens: number }>;
  byStopReason: Array<{ stopReason: string; runs: number }>;
}

const TASK_EXCERPT_LIMIT = 300;

function historyPath(dir: string): string {
  return join(dir, ".opencode-foreman", "runs.jsonl");
}

/**
 * Appends one line per run. JSONL rather than a rewritten JSON array so a crashed or killed run
 * can never truncate the records that came before it, and so tailing the file is cheap.
 */
export function recordRun(dir: string, record: RunRecord): void {
  const stateDir = join(dir, ".opencode-foreman");
  if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
  try {
    appendFileSync(historyPath(dir), `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // History is an observability aid, never a correctness dependency — a failed write must not
    // take down a run whose actual work already succeeded.
  }
}

export function bundleToRecord(
  bundle: DelegateBundle,
  meta: { task: string; durationMs: number },
): RunRecord {
  return {
    at: new Date().toISOString(),
    sessionId: bundle.sessionId,
    task: meta.task.length > TASK_EXCERPT_LIMIT ? `${meta.task.slice(0, TASK_EXCERPT_LIMIT)}…` : meta.task,
    model: bundle.model,
    agent: bundle.agent,
    attempt: bundle.attempt,
    ok: bundle.ok,
    stopReason: bundle.stopReason,
    filesChanged: bundle.diffStats.filesChanged,
    additions: bundle.diffStats.additions,
    deletions: bundle.diffStats.deletions,
    verifyCommand: bundle.verify?.command ?? null,
    verifyExitCode: bundle.verify?.exitCode ?? null,
    tokens: bundle.tokens?.total ?? null,
    cost: bundle.cost,
    durationMs: meta.durationMs,
  };
}

export function readHistory(dir: string, limit = 20): RunRecord[] {
  const path = historyPath(dir);
  if (!existsSync(path)) return [];
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const records: RunRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      records.push(JSON.parse(trimmed) as RunRecord);
    } catch {
      continue;
    }
  }
  return limit > 0 ? records.slice(-limit) : records;
}

export function summarizeHistory(dir: string): HistorySummary {
  const records = readHistory(dir, 0);
  const byModel = new Map<string, { runs: number; succeeded: number; cost: number; tokens: number }>();
  const byStopReason = new Map<string, number>();

  const summary: HistorySummary = {
    runs: records.length,
    succeeded: 0,
    failed: 0,
    totalCost: 0,
    totalTokens: 0,
    totalFilesChanged: 0,
    totalAdditions: 0,
    totalDeletions: 0,
    totalDurationMs: 0,
    byModel: [],
    byStopReason: [],
  };

  for (const r of records) {
    if (r.ok) summary.succeeded += 1;
    else summary.failed += 1;
    summary.totalCost += r.cost ?? 0;
    summary.totalTokens += r.tokens ?? 0;
    summary.totalFilesChanged += r.filesChanged;
    summary.totalAdditions += r.additions;
    summary.totalDeletions += r.deletions;
    summary.totalDurationMs += r.durationMs;

    const modelKey = r.model ?? "(unknown)";
    const entry = byModel.get(modelKey) ?? { runs: 0, succeeded: 0, cost: 0, tokens: 0 };
    entry.runs += 1;
    if (r.ok) entry.succeeded += 1;
    entry.cost += r.cost ?? 0;
    entry.tokens += r.tokens ?? 0;
    byModel.set(modelKey, entry);

    const reasonKey = r.stopReason ?? "(none)";
    byStopReason.set(reasonKey, (byStopReason.get(reasonKey) ?? 0) + 1);
  }

  summary.byModel = [...byModel.entries()]
    .map(([model, v]) => ({ model, ...v }))
    .sort((a, b) => b.runs - a.runs);
  summary.byStopReason = [...byStopReason.entries()]
    .map(([stopReason, runs]) => ({ stopReason, runs }))
    .sort((a, b) => b.runs - a.runs);
  return summary;
}
