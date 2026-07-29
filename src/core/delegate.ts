import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDirAllowed, ensureGuardrails, scrubSecrets } from "./guardrails.js";
import { ensureRepo, snapshot, diffText, diffNameStatus, diffNumstat, diffFileStats, revertToSnapshot, type Snapshot } from "./git.js";
import { runOpenCode } from "./runner.js";
import { runVerify } from "./verify.js";
import { inferVerifyCommand } from "./detect.js";
import { buildBundle } from "./bundle.js";
import { getSessionDefaults, listFreeModels, buildFallbackChain } from "./models.js";
import { bundleToRecord, recordRun } from "./history.js";
import { withDirLock, LockBusyError, inspectLock } from "./lock.js";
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
  /** Supporting background (file paths, snippets, constraints) appended to the task — not method. */
  context?: string;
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
  return join(dir, ".opencode-foreman", "checkpoints.json");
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
  const d = join(dir, ".opencode-foreman");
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

/**
 * Folds optional supporting context into the task message. The framing is deliberately
 * non-invasive: the context is background the worker MAY draw on, and how it implements is
 * explicitly left as its call — Claude sets the "what", OpenCode owns the "how".
 */
function composeMessage(task: string, context?: string): string {
  if (!context || context.trim().length === 0) return task;
  return `${task}\n\n--- Supporting context (background you can draw on; how you use it, and how you implement, is your call) ---\n${context.trim()}`;
}

const EMPTY_DIFF_STATS = { filesChanged: 0, additions: 0, deletions: 0 };

interface ResolvedVerify {
  command?: string;
  source: "explicit" | "config" | "inferred";
}

/** Precedence: per-call command > configured default > inferred from the project (if autoVerify). */
function resolveVerifyCommand(dir: string, callVerify: string | undefined, config: DelegateConfig): ResolvedVerify {
  if (callVerify) return { command: callVerify, source: "explicit" };
  if (config.verify) return { command: config.verify, source: "config" };
  if (!config.autoVerify) return { command: undefined, source: "explicit" };
  const inferred = inferVerifyCommand(dir);
  return inferred ? { command: inferred.command, source: "inferred" } : { command: undefined, source: "explicit" };
}

function deniedBundle(reason: string): DelegateBundle {
  return {
    sessionId: null,
    ok: false,
    summary: null,
    changedFiles: [],
    fileStats: [],
    diffStats: EMPTY_DIFF_STATS,
    verify: null,
    diffTruncated: "",
    diffFullHandle: null,
    attempt: 0,
    model: null,
    agent: null,
    tokens: null,
    cost: null,
    spend: { tokens: 0, cost: 0, attempts: 0 },
    stopReason: "denied_dir",
    warnings: [reason],
  };
}

function lockedBundle(reason: string): DelegateBundle {
  return {
    ...deniedBundle(reason),
    stopReason: "locked",
  };
}

function needsModelChoiceBundle(config: DelegateConfig): DelegateBundle {
  const options = [...config.preferredModels, ...listFreeModels().map((m) => m.id).filter((id) => !config.preferredModels.includes(id))];
  const msg =
    options.length > 0
      ? `No model selected for this session. Call set_session_defaults with one of: ${options.join(", ")} (or pass "model" explicitly), then retry. "${options[0]}" is the recommended default.`
      : `No model selected and no free models were discovered (is OpenCode installed and reachable?). Pass "model" explicitly.`;
  return {
    sessionId: null,
    ok: false,
    summary: msg,
    changedFiles: [],
    fileStats: [],
    diffStats: EMPTY_DIFF_STATS,
    verify: null,
    diffTruncated: "",
    diffFullHandle: null,
    attempt: 0,
    model: null,
    agent: null,
    tokens: null,
    cost: null,
    spend: { tokens: 0, cost: 0, attempts: 0 },
    stopReason: "needs_model_choice",
    warnings: [],
  };
}

interface Spend {
  tokens: number;
  cost: number;
  attempts: number;
}

/**
 * Retries are the expensive part: maxAttempts and maxModelFallbacks compound, so one delegation can
 * legitimately fan out to several full runs of a high-reasoning model. These ceilings bound the
 * whole delegation rather than any single run, and are checked *before* spending another attempt so
 * the limit is a limit rather than a post-mortem. Work already completed is always returned.
 */
function budgetExceeded(spend: Spend, config: DelegateConfig): string | null {
  if (config.maxCostUsd > 0 && spend.cost >= config.maxCostUsd) {
    return `delegation stopped: cumulative cost $${spend.cost.toFixed(4)} reached the maxCostUsd limit of $${config.maxCostUsd}`;
  }
  if (config.maxTokensPerTask > 0 && spend.tokens >= config.maxTokensPerTask) {
    return `delegation stopped: cumulative ${spend.tokens} tokens reached the maxTokensPerTask limit of ${config.maxTokensPerTask}`;
  }
  return null;
}

function addSpend(spend: Spend, bundle: DelegateBundle): Spend {
  return {
    tokens: spend.tokens + (bundle.tokens?.total ?? 0),
    cost: spend.cost + (bundle.cost ?? 0),
    attempts: spend.attempts + 1,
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
  // Reasoning effort precedence: explicit per-call > session default > config default ("high").
  const variant = overrides.variant ?? defaults.variant ?? config.defaultVariant;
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
  const startedAt = Date.now();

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
  const fileStats = diffFileStats(dir, before.commit, after.commit);
  const fullDiff = diffText(dir, before.commit, after.commit);
  const diffStats = diffNumstat(dir, before.commit, after.commit);
  const resolvedVerify = resolveVerifyCommand(dir, verify, config);
  const verifyResult = await runVerify(
    dir,
    resolvedVerify.command,
    config.timeoutMs,
    VERIFY_TAIL_LINES,
    resolvedVerify.source,
  );

  let stopReason: DelegateBundle["stopReason"] = null;
  if (runResult.timedOut || runResult.noOutputTimedOut) stopReason = "timeout";
  else if (verifyResult.ran && verifyResult.exitCode === 0) stopReason = "verify_passed";
  else if (!verifyResult.ran) stopReason = "no_verify_ran";

  const bundle = buildBundle({
    dir,
    runResult: { ...runResult, sessionId: effectiveSessionId },
    verify: verifyResult,
    changedFiles,
    fileStats,
    diffStats,
    fullDiff,
    attempt,
    model: target.model,
    agent: target.agent,
    stopReason,
    diffTruncateLines: config.diffTruncateLines,
    knownSecrets: [process.env.OPENROUTER_API_KEY, process.env.CONTEXT7_API_KEY],
  });

  const recordedTask = scrubSecrets(message, [process.env.OPENROUTER_API_KEY, process.env.CONTEXT7_API_KEY]);
  recordRun(dir, bundleToRecord(bundle, { task: recordedTask, durationMs: Date.now() - startedAt }));
  return bundle;
}

/**
 * Model-hang resilience: a timed-out/hung run is treated as an infrastructure failure, not a
 * "the code is wrong" signal, so it's routed around automatically (bounded by
 * config.maxModelFallbacks) regardless of maxAttempts — the caller shouldn't have to notice or
 * manually retry a free model that stopped responding. Verify-failure retries (maxAttempts) are
 * a separate, opt-in mechanism gated on the *same* model/session. Only delegateTask gets this
 * loop: delegateContinue is an explicit, single Claude-driven follow-up call where the caller can
 * already pass a different `model` itself if a previous continue call hung.
 */
export async function delegateTask(input: DelegateTaskInput, config: DelegateConfig): Promise<DelegateBundle> {
  const dirCheck = checkDirAllowed(input.dir, config.allowedRoot);
  if (!dirCheck.ok) return deniedBundle(dirCheck.reason ?? "directory not allowed");

  const target = resolveTarget(input.dir, config, input);
  if (!target) return needsModelChoiceBundle(config);

  try {
    return await withDirLock(input.dir, input.title ?? input.task.slice(0, 80), config.timeoutMs, () =>
      runDelegation(input, config, target),
    );
  } catch (err) {
    if (err instanceof LockBusyError) return lockedBundle(err.message);
    throw err;
  }
}

async function runDelegation(
  input: DelegateTaskInput,
  config: DelegateConfig,
  target: ResolvedTarget,
): Promise<DelegateBundle> {
  // Consult config.maxAttempts (default 3) when the caller doesn't pass one, so the auto-retry loop
  // actually gives the model room to iterate by default — a config value set here was previously dead.
  // A caller can still pass maxAttempts: 1 to force a single Claude-driven run.
  const requestedAttempts = input.maxAttempts ?? config.maxAttempts;
  const maxAttempts = requestedAttempts > 1 ? requestedAttempts : 1;
  const modelChain = buildFallbackChain(target.model, config.preferredModels).slice(
    0,
    1 + Math.max(0, config.maxModelFallbacks),
  );
  const taskMessage = composeMessage(input.task, input.context);

  let modelIndex = 0;
  let attempt = 1;
  let bundle = await runOnce({
    dir: input.dir,
    config,
    message: taskMessage,
    target: { ...target, model: modelChain[0]! },
    title: input.title,
    verify: input.verify,
    attempt,
  });
  let spend = addSpend({ tokens: 0, cost: 0, attempts: 0 }, bundle);
  let diffHashes: string[] = bundle.stopReason === null ? [hashDiff(bundle.diffTruncated)] : [];

  for (;;) {
    const overBudget = budgetExceeded(spend, config);
    if (overBudget) {
      bundle = { ...bundle, spend, stopReason: "budget_exceeded", warnings: [...bundle.warnings, overBudget] };
      return bundle;
    }

    if (bundle.stopReason === "timeout" && modelIndex + 1 < modelChain.length) {
      modelIndex += 1;
      attempt += 1;
      bundle = await runOnce({
        dir: input.dir,
        config,
        message: taskMessage,
        target: { ...target, model: modelChain[modelIndex]! },
        title: input.title,
        verify: input.verify,
        attempt,
      });
      spend = addSpend(spend, bundle);
      diffHashes = bundle.stopReason === null ? [hashDiff(bundle.diffTruncated)] : [];
      continue;
    }

    if (bundle.stopReason === null && attempt < maxAttempts) {
      attempt += 1;
      const correction = `The previous attempt did not pass verification. Verify output:\n${bundle.verify?.outputTail ?? "(no verify output)"}\nPlease fix the issue and try again.`;
      bundle = await runOnce({
        dir: input.dir,
        config,
        message: correction,
        target: { ...target, model: modelChain[modelIndex]! },
        sessionId: bundle.sessionId ?? undefined,
        verify: input.verify,
        attempt,
      });
      spend = addSpend(spend, bundle);

      const hash = hashDiff(bundle.diffTruncated);
      if (bundle.stopReason === null) {
        if (diffHashes[diffHashes.length - 1] === hash) {
          bundle = { ...bundle, stopReason: "no_progress" };
        } else if (diffHashes.length >= 2 && diffHashes[diffHashes.length - 2] === hash) {
          bundle = { ...bundle, stopReason: "oscillation" };
        }
      }
      diffHashes.push(hash);
      continue;
    }

    break;
  }

  if (bundle.stopReason === null && attempt >= maxAttempts) {
    bundle = { ...bundle, stopReason: "max_attempts" };
  }
  return { ...bundle, spend };
}

export async function delegateContinue(input: DelegateContinueInput, config: DelegateConfig): Promise<DelegateBundle> {
  const dirCheck = checkDirAllowed(input.dir, config.allowedRoot);
  if (!dirCheck.ok) return deniedBundle(dirCheck.reason ?? "directory not allowed");

  const target = resolveTarget(input.dir, config, input);
  if (!target) return needsModelChoiceBundle(config);

  try {
    return await withDirLock(input.dir, `continue ${input.sessionId}`, config.timeoutMs, () =>
      runOnce({
        dir: input.dir,
        config,
        message: input.message,
        target,
        sessionId: input.sessionId,
        verify: input.verify,
        attempt: 1,
      }),
    );
  } catch (err) {
    if (err instanceof LockBusyError) return lockedBundle(err.message);
    throw err;
  }
}

export interface RevertResult {
  ok: boolean;
  revertedTo: string;
  message: string;
}

export function delegateRevert(dir: string, target: { sessionId?: string; checkpointRef?: string }): RevertResult {
  // Reverting while a delegation is mid-flight would roll back files the active run is still
  // writing, leaving a tree that matches neither the checkpoint nor the run's intent.
  const holder = inspectLock(dir);
  if (holder) {
    return {
      ok: false,
      revertedTo: "",
      message: `refusing to revert while a run is active in this directory (pid ${holder.pid}, task: ${holder.label})`,
    };
  }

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
