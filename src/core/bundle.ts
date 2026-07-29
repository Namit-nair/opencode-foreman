import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { scrubSecrets } from "./guardrails.js";
import type { ChangedFile, FileDiffStat } from "./git.js";
import type { DelegateBundle, DiffStats, ParsedRunResult, TokenUsage, VerifyResult } from "./types.js";

const WRITE_LIKE_TOOLS = new Set(["write", "edit", "patch", "multiedit"]);

const TAMPER_FILENAMES = new Set([
  "package.json",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "makefile",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zshrc",
]);

export interface BuildBundleInput {
  dir: string;
  runResult: ParsedRunResult;
  verify: VerifyResult;
  changedFiles: ChangedFile[];
  fileStats: FileDiffStat[];
  diffStats: DiffStats;
  fullDiff: string;
  attempt: number;
  model: string | null;
  agent: string | null;
  stopReason: DelegateBundle["stopReason"];
  diffTruncateLines: number;
  knownSecrets: Array<string | undefined>;
}

function writeFullDiff(dir: string, diff: string): string {
  const diffsDir = join(dir, ".opencode-foreman", "diffs");
  if (!existsSync(diffsDir)) mkdirSync(diffsDir, { recursive: true });
  const file = join(diffsDir, `${Date.now()}-${randomBytes(4).toString("hex")}.diff`);
  writeFileSync(file, diff, "utf8");
  return file;
}

function truncate(diff: string, maxLines: number): string {
  const lines = diff.split("\n");
  if (lines.length <= maxLines) return diff;
  const omitted = lines.length - maxLines;
  return `${lines.slice(0, maxLines).join("\n")}\n... (${omitted} more lines omitted; use fetch_full_diff for the rest)`;
}

function aggregateUsage(raw: ParsedRunResult["raw"]): { tokens: TokenUsage | null; cost: number | null } {
  let total = 0;
  let input = 0;
  let output = 0;
  let reasoning = 0;
  let cacheWrite = 0;
  let cacheRead = 0;
  let cost = 0;
  let found = false;
  for (const event of raw) {
    const t = event.part?.tokens;
    if (t) {
      found = true;
      total += t.total ?? 0;
      input += t.input ?? 0;
      output += t.output ?? 0;
      reasoning += t.reasoning ?? 0;
      cacheWrite += t.cache?.write ?? 0;
      cacheRead += t.cache?.read ?? 0;
    }
    if (typeof event.part?.cost === "number") {
      found = true;
      cost += event.part.cost;
    }
  }
  if (!found) return { tokens: null, cost: null };
  return { tokens: { total, input, output, reasoning, cache: { write: cacheWrite, read: cacheRead } }, cost };
}

export function buildBundle(input: BuildBundleInput): DelegateBundle {
  const { runResult, verify, changedFiles, fileStats, diffStats, attempt, model, agent, stopReason, diffTruncateLines } = input;

  const warnings: string[] = [];
  if (runResult.timedOut) warnings.push(`run timed out and was killed`);
  if (runResult.noOutputTimedOut) warnings.push(`run produced no output for the configured watchdog period and was killed (likely hung)`);
  if (runResult.parseErrors.length > 0) {
    warnings.push(`${runResult.parseErrors.length} line(s) of agent output could not be parsed as JSON events`);
  }
  const claimedWrite = runResult.toolCalls.some((t) => WRITE_LIKE_TOOLS.has(t.tool) && t.status === "completed");
  if (claimedWrite && changedFiles.length === 0) {
    warnings.push(
      "agent reported completed file write(s) but git detected no actual changes on disk — treat the agent's self-report as unreliable and trust verify/diff instead",
    );
  }
  if (verify.timedOut) warnings.push("verify command timed out");
  if (verify.ran && verify.source === "inferred") {
    warnings.push(
      `no verify command was supplied, so "${verify.command}" was inferred from the project layout — a pass here means that command succeeded, not necessarily that the task is done; supply an explicit verify for a real gate`,
    );
  }

  const tamperedFiles = changedFiles.filter((f) => TAMPER_FILENAMES.has(basename(f.path).toLowerCase()));
  if (tamperedFiles.length > 0) {
    warnings.push(
      `run modified tooling/config file(s) that verify executes via shell (${tamperedFiles.map((f) => f.path).join(", ")}) — the verify result may not be fully trustworthy if these were tampered with; review the diff for these files`,
    );
  }

  const scrubbedSummary = runResult.finalText ? scrubSecrets(runResult.finalText, input.knownSecrets) : null;
  const scrubbedDiff = scrubSecrets(input.fullDiff, input.knownSecrets);
  const scrubbedVerifyTail = scrubSecrets(verify.outputTail, input.knownSecrets);

  const diffFullHandle = scrubbedDiff.trim().length > 0 ? writeFullDiff(input.dir, scrubbedDiff) : null;

  const ok =
    !runResult.timedOut &&
    !runResult.noOutputTimedOut &&
    (verify.ran ? verify.exitCode === 0 : true);

  const { tokens, cost } = aggregateUsage(runResult.raw);

  return {
    sessionId: runResult.sessionId,
    ok,
    summary: scrubbedSummary,
    changedFiles: changedFiles.map((f) => `${f.status} ${f.path}`),
    fileStats,
    diffStats,
    verify: { ...verify, outputTail: scrubbedVerifyTail },
    diffTruncated: truncate(scrubbedDiff, diffTruncateLines),
    diffFullHandle,
    attempt,
    model,
    agent,
    tokens,
    cost,
    spend: { tokens: tokens?.total ?? 0, cost: cost ?? 0, attempts: attempt },
    stopReason,
    warnings,
  };
}
