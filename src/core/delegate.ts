import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDirAllowed, ensureGuardrails } from "./guardrails.js";
import { ensureRepo, snapshot, diffText, diffNameStatus, revertToSnapshot, type Snapshot } from "./git.js";
import { runOpenCode } from "./runner.js";
import { runVerify } from "./verify.js";
import { buildBundle } from "./bundle.js";
import { getSessionDefaults, listFreeModels } from "./models.js";
import type { DelegateConfig, DelegateBundle } from "./types.js";

const VERIFY_TAIL_LINES = 60;

export interface DelegateTaskInput {
  task: string;
  dir: string;
  verify?: string;
  model?: string;
  agent?: string;
  variant?: string;
  title?: string;
  /** >1 enables an internal auto-retry loop; default (1) is Claude-driven: one run, one bundle. */
  maxAttempts?: number;
}

export interface DelegateContinueInput {
  sessionId: string;
  dir: string;
  message: string;
  verify?: string;
  model?: string;
  agent?: string;
  variant?: string;
}

interface CheckpointRecord {
  initial: Snapshot;
  last: Snapshot;
}
type CheckpointStore = Record<string, CheckpointRecord>;

function checkpointsPath(dir: string): string {
  return join(dir, ".opencode-delegate", "checkpoints.json");
}

export function loadCheckpoints(dir: string): CheckpointStore {
  const p = checkpointsPath(dir);
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, "utf8")) as CheckpointStore;
  } catch {
    return {};
  }
}

function saveCheckpoints(dir: string, store: CheckpointStore): void {
  const d = join(dir, ".opencode-delegate");
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
  writeFileSync(checkpointsPath(dir), JSON.stringify(store, null, 2), "utf8");
}

function recordCheckpoint(dir: string, sessionId: string, before: Snapshot, after: Snapshot): void {
  const store = loadCheckpoints(dir);
  const existing = store[sessionId];
  store[sessionId] = { initial: existing?.initial ?? before, last: after };
  saveCheckpoints(dir, store);
}

function hashDiff(diff: string): string {
  return createHash("sha256").update(diff).digest("hex");
}

function deniedBundle(reason: string): DelegateBundle {
  return {
    sessionId: null,
    ok: false,
    summary: null,
    changedFiles: [],
    verify: null,
    diffTruncated: "",
    diffFullHandle: null,
    attempt: 0,
    stopReason: "denied_dir",
    model: null,
    agent: null,
    warnings: [reason],
  };
}

function needsModelChoiceBundle(): DelegateBundle {
  const options = listFreeModels().map((m) => m.id);
  const msg =
    options.length > 0
      ? `No model selected for this session. Call set_session_defaults with one of: ${options.join(", ")} (or pass "model" explicitly), then retry.`
      : `No model selected and no free models were discovered (is OpenCode installed and reachable?). Pass "model" explicitly.`;
  return {
    sessionId: null,
    ok: false,
    summary: msg,
    changedFiles: [],
    verify: null,
    diffTruncated: "",
    diffFullHandle: null,
    attempt: 0,
    stopReason: "needs_model_choice",
    model: null,
    agent: null,
    warnings: [],
  };
}

interface ResolvedTarget {
  model: string;
  agent: string;
  variant?: string;
}

function resolveTarget(
  dir: string,
  config: DelegateConfig,
  overrides: { model?: string; agent?: string; variant?: string },
): ResolvedTarget | null {
  const defaults = getSessionDefaults(dir);
  const model = overrides.model ?? defaults.model;
  if (!model) return null;
  const agent = overrides.agent ?? defaults.agent ?? config.defaultAgent;
  const variant = overrides.variant ?? defaults.variant;
  return { model, agent, variant };
}

async function runOnce(params: {
  dir: string;
  config: DelegateConfig;
  message: string;
  target: ResolvedTarget;
  sessionId?: string;
  verify?: string;
  title?: string;
  attempt: number;
}): Promise<DelegateBundle> {
  const { dir, config, message, target, sessionId, verify, title, attempt } = params;

  ensureRepo(dir);
  ensureGuardrails(dir, config.denyList);

  const before = snapshot(dir, "checkpoint");
  const runResult = await runOpenCode({
    dir,
    model: target.model,
    agent: target.agent,
    variant: target.variant,
    sessionId,
    fork: false,
    title,
    timeoutMs: config.timeoutMs,
    noOutputTimeoutMs: config.noOutputTimeoutMs,
    env: process.env,
    message,
    pure: config.pure,
  });
  const after = snapshot(dir, "post-run");

  const effectiveSessionId = runResult.sessionId ?? sessionId ?? null;
  if (effectiveSessionId) recordCheckpoint(dir, effectiveSessionId, before, after);

  const changedFiles = diffNameStatus(dir, before.commit, after.commit);
  const fullDiff = diffText(dir, before.commit, after.commit);
  const verifyResult = await runVerify(dir, verify ?? config.verify, config.timeoutMs, VERIFY_TAIL_LINES);

  let stopReason: DelegateBundle["stopReason"] = null;
  if (runResult.timedOut || runResult.noOutputTimedOut) stopReason = "timeout";
  else if (verifyResult.ran && verifyResult.exitCode === 0) stopReason = "verify_passed";
  else if (!verifyResult.ran) stopReason = "no_verify_ran";

  return buildBundle({
    dir,
    runResult: { ...runResult, sessionId: effectiveSessionId },
    verify: verifyResult,
    changedFiles,
    fullDiff,
    attempt,
    model: target.model,
    agent: target.agent,
    stopReason,
    diffTruncateLines: config.diffTruncateLines,
    knownSecrets: [process.env.OPENROUTER_API_KEY, process.env.CONTEXT7_API_KEY],
  });
}

export async function delegateTask(input: DelegateTaskInput, config: DelegateConfig): Promise<DelegateBundle> {
  const dirCheck = checkDirAllowed(input.dir, config.allowedRoot);
  if (!dirCheck.ok) return deniedBundle(dirCheck.reason ?? "directory not allowed");

  const target = resolveTarget(input.dir, config, input);
  if (!target) return needsModelChoiceBundle();

  const maxAttempts = input.maxAttempts && input.maxAttempts > 1 ? input.maxAttempts : 1;

  let bundle = await runOnce({
    dir: input.dir,
    config,
    message: input.task,
    target,
    title: input.title,
    verify: input.verify,
    attempt: 1,
  });

  if (maxAttempts === 1) return bundle;

  const diffHashes: string[] = [hashDiff(bundle.diffTruncated)];
  let attempt = 1;
  while (bundle.stopReason === null && attempt < maxAttempts) {
    attempt += 1;
    const correction = `The previous attempt did not pass verification. Verify output:\n${bundle.verify?.outputTail ?? "(no verify output)"}\nPlease fix the issue and try again.`;
    bundle = await runOnce({
      dir: input.dir,
      config,
      message: correction,
      target,
      sessionId: bundle.sessionId ?? undefined,
      verify: input.verify,
      attempt,
    });

    const hash = hashDiff(bundle.diffTruncated);
    if (bundle.stopReason === null) {
      if (diffHashes[diffHashes.length - 1] === hash) {
        bundle = { ...bundle, stopReason: "no_progress" };
      } else if (diffHashes.length >= 2 && diffHashes[diffHashes.length - 2] === hash) {
        bundle = { ...bundle, stopReason: "oscillation" };
      }
    }
    diffHashes.push(hash);
  }
  if (bundle.stopReason === null && attempt >= maxAttempts) {
    bundle = { ...bundle, stopReason: "max_attempts" };
  }
  return bundle;
}

export async function delegateContinue(input: DelegateContinueInput, config: DelegateConfig): Promise<DelegateBundle> {
  const dirCheck = checkDirAllowed(input.dir, config.allowedRoot);
  if (!dirCheck.ok) return deniedBundle(dirCheck.reason ?? "directory not allowed");

  const target = resolveTarget(input.dir, config, input);
  if (!target) return needsModelChoiceBundle();

  return runOnce({
    dir: input.dir,
    config,
    message: input.message,
    target,
    sessionId: input.sessionId,
    verify: input.verify,
    attempt: 1,
  });
}

export interface RevertResult {
  ok: boolean;
  revertedTo: string;
  message: string;
}

export function delegateRevert(dir: string, target: { sessionId?: string; checkpointRef?: string }): RevertResult {
  let targetCommit: string | undefined = target.checkpointRef;
  if (!targetCommit && target.sessionId) {
    const store = loadCheckpoints(dir);
    targetCommit = store[target.sessionId]?.initial.commit;
  }
  if (!targetCommit) {
    return { ok: false, revertedTo: "", message: "no checkpoint found for the given sessionId/checkpointRef" };
  }
  const now = snapshot(dir, "pre-revert");
  revertToSnapshot(dir, targetCommit, now.commit);
  return { ok: true, revertedTo: targetCommit, message: `reverted working tree to checkpoint ${targetCommit}` };
}
