import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { scrubSecrets } from "./guardrails.js";
import type { ChangedFile } from "./git.js";
import type { DelegateBundle, ParsedRunResult, VerifyResult } from "./types.js";

const WRITE_LIKE_TOOLS = new Set(["write", "edit", "patch", "multiedit"]);

export interface BuildBundleInput {
  dir: string;
  runResult: ParsedRunResult;
  verify: VerifyResult;
  changedFiles: ChangedFile[];
  fullDiff: string;
  attempt: number;
  model: string | null;
  agent: string | null;
  stopReason: DelegateBundle["stopReason"];
  diffTruncateLines: number;
  knownSecrets: Array<string | undefined>;
}

function writeFullDiff(dir: string, diff: string): string {
  const diffsDir = join(dir, ".opencode-delegate", "diffs");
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

export function buildBundle(input: BuildBundleInput): DelegateBundle {
  const { runResult, verify, changedFiles, attempt, model, agent, stopReason, diffTruncateLines } = input;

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

  const scrubbedSummary = runResult.finalText ? scrubSecrets(runResult.finalText, input.knownSecrets) : null;
  const scrubbedDiff = scrubSecrets(input.fullDiff, input.knownSecrets);
  const scrubbedVerifyTail = scrubSecrets(verify.outputTail, input.knownSecrets);

  const diffFullHandle = scrubbedDiff.trim().length > 0 ? writeFullDiff(input.dir, scrubbedDiff) : null;

  const ok =
    !runResult.timedOut &&
    !runResult.noOutputTimedOut &&
    (verify.ran ? verify.exitCode === 0 : true);

  return {
    sessionId: runResult.sessionId,
    ok,
    summary: scrubbedSummary,
    changedFiles: changedFiles.map((f) => `${f.status} ${f.path}`),
    verify: { ...verify, outputTail: scrubbedVerifyTail },
    diffTruncated: truncate(scrubbedDiff, diffTruncateLines),
    diffFullHandle,
    attempt,
    stopReason,
    model,
    agent,
    warnings,
  };
}
