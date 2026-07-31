#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, existsSync } from "node:fs";
import { resolve, basename } from "node:path";
import { loadConfig } from "./core/config.js";
import { INVOCATION_GATE, SERVER_INSTRUCTIONS } from "./core/guidance.js";
import { runDoctor } from "./core/doctor.js";
import { readHistory, summarizeHistory } from "./core/history.js";
import { inferVerifyCommand } from "./core/detect.js";
import { listFreeModels, listModels, listAgents, setSessionDefaults, getSessionDefaults } from "./core/models.js";
import { delegateTask, delegateContinue, delegateRevert, loadCheckpoints } from "./core/delegate.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

function textResult(value: unknown, isError = false): CallToolResult {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text", text }], isError };
}

async function safe(fn: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return textResult(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

const server = new McpServer(
  { name: "opencode-foreman", version: "0.1.0" },
  { instructions: SERVER_INSTRUCTIONS },
);

const ONLY_ON_REQUEST = INVOCATION_GATE;

server.registerTool(
  "list_models",
  {
    title: "List available models",
    description: ONLY_ON_REQUEST +
      "Lists free models opencode-foreman can drive (OpenCode Zen free models now; openrouter/* once OPENROUTER_API_KEY is set). Use this to show the user their options before picking a session default with set_session_defaults.",
    inputSchema: { all: z.boolean().optional().describe("include non-free models too") },
  },
  async ({ all }) => safe(() => textResult(all ? listModels() : listFreeModels())),
);

server.registerTool(
  "list_agents",
  {
    title: "List available agents",
    description: ONLY_ON_REQUEST +
      "Lists OpenCode agents that can execute a delegated task (typically 'build' for full read/write/bash, 'plan' for read-only).",
    inputSchema: {},
  },
  async () => safe(() => textResult(listAgents())),
);

server.registerTool(
  "set_session_defaults",
  {
    title: "Set session default model/agent/variant",
    description: ONLY_ON_REQUEST +
      "Persists the default model (and optionally agent/reasoning-variant) to use for delegate_task/delegate_continue calls in this directory, so they don't need to be repeated on every call.",
    inputSchema: {
      dir: z.string().describe("target project directory"),
      model: z.string().optional(),
      agent: z.string().optional(),
      variant: z.string().optional(),
    },
  },
  async ({ dir, model, agent, variant }) =>
    safe(() => {
      const absDir = resolve(dir);
      const defaults = setSessionDefaults(absDir, { model, agent, variant });
      return textResult({ dir: absDir, defaults });
    }),
);

server.registerTool(
  "get_session_defaults",
  {
    title: "Get session default model/agent/variant",
    description: ONLY_ON_REQUEST + "Shows the currently persisted default model/agent/variant for a directory.",
    inputSchema: { dir: z.string() },
  },
  async ({ dir }) => safe(() => textResult(getSessionDefaults(resolve(dir)))),
);

server.registerTool(
  "delegate_task",
  {
    title: "Delegate a new coding task",
    description: ONLY_ON_REQUEST +
      "Delegates a coding task to OpenCode CLI driven by a free model — OpenCode does the actual implementation work (reading, editing, running bash), not Claude. Returns a compact result bundle (summary, changed files, verify result, truncated diff). If no model has been chosen for this directory yet and none is passed here, returns a prompt to choose one via set_session_defaults instead of running. Ground truth (changed files, diff, verify) comes from git and the verify command, not from the agent's self-report — a hung/rate-limited model is automatically retried on the next free model rather than failing outright.",
    inputSchema: {
      task: z.string().describe("the task to delegate"),
      dir: z.string().describe("target project directory"),
      context: z.string().optional().describe("supporting background for the worker: relevant file paths, code snippets, error messages, constraints. This is context to draw on, NOT instructions on how to implement — the worker owns the how."),
      verify: z.string().optional().describe("shell command to verify success, e.g. \"npm test\""),
      model: z.string().optional().describe("override the session default model for this call"),
      agent: z.string().optional().describe("override the session default agent for this call"),
      variant: z.string().optional().describe("override reasoning effort for this call"),
      title: z.string().optional(),
      maxAttempts: z.number().int().positive().optional().describe("enable internal auto-retry up to this many attempts (default: 1, single run)"),
    },
  },
  async (input) =>
    safe(async () => {
      const dir = resolve(input.dir);
      const config = loadConfig(dir);
      const bundle = await delegateTask({ ...input, dir }, config);
      return textResult(bundle, !bundle.ok && bundle.stopReason !== "no_verify_ran");
    }),
);

server.registerTool(
  "delegate_continue",
  {
    title: "Continue a delegated session",
    description: ONLY_ON_REQUEST +
      "Resumes an existing OpenCode session (from delegate_task) with a follow-up message — e.g. a correction after a failed verify. Can switch model/agent/variant mid-session; the session's history is preserved by OpenCode regardless.",
    inputSchema: {
      sessionId: z.string(),
      dir: z.string(),
      message: z.string(),
      verify: z.string().optional(),
      model: z.string().optional(),
      agent: z.string().optional(),
      variant: z.string().optional(),
    },
  },
  async (input) =>
    safe(async () => {
      const dir = resolve(input.dir);
      const config = loadConfig(dir);
      const bundle = await delegateContinue({ ...input, dir }, config);
      return textResult(bundle, !bundle.ok && bundle.stopReason !== "no_verify_ran");
    }),
);

server.registerTool(
  "delegate_status",
  {
    title: "Get last known checkpoint state for a session",
    description: ONLY_ON_REQUEST + "Shows the recorded initial and last checkpoint commits for a delegated session in a directory.",
    inputSchema: { sessionId: z.string(), dir: z.string() },
  },
  async ({ sessionId, dir }) =>
    safe(() => {
      const store = loadCheckpoints(resolve(dir));
      const record = store[sessionId];
      return textResult(record ? { found: true, ...record } : { found: false });
    }),
);

server.registerTool(
  "delegate_revert",
  {
    title: "Revert to a checkpoint",
    description: ONLY_ON_REQUEST +
      "Reverts the target directory's working tree to a checkpoint — either the initial checkpoint of a session (by sessionId) or a specific checkpoint commit hash. Deletes files created since the checkpoint and restores modified/deleted tracked files.",
    inputSchema: {
      dir: z.string(),
      sessionId: z.string().optional(),
      checkpointRef: z.string().optional(),
    },
  },
  async ({ dir, sessionId, checkpointRef }) =>
    safe(() => {
      const result = delegateRevert(resolve(dir), { sessionId, checkpointRef });
      return textResult(result, !result.ok);
    }),
);

server.registerTool(
  "fetch_full_diff",
  {
    title: "Fetch the full (untruncated) diff",
    description: ONLY_ON_REQUEST +
      "Reads the full diff file referenced by a bundle's diffFullHandle, for when the truncated diff in the bundle isn't enough.",
    inputSchema: { path: z.string().describe("the diffFullHandle path from a previous bundle") },
  },
  async ({ path }) =>
    safe(() => {
      const abs = resolve(path);
      if (!abs.includes(".opencode-foreman") || basename(abs).split(".").pop() !== "diff") {
        return textResult("Error: path must be a .diff file under a .opencode-foreman directory", true);
      }
      if (!existsSync(abs)) return textResult("Error: file not found", true);
      return textResult(readFileSync(abs, "utf8"));
    }),
);

server.registerTool(
  "foreman_doctor",
  {
    title: "Check the delegation environment",
    description: ONLY_ON_REQUEST +
      "Verifies everything delegation depends on: the opencode binary, git, discoverable free models, whether a model has been chosen for this directory, and whether a verify command exists. Run this first if a delegate call fails in a way that looks like a tool bug — it usually isn't one. Returns ok/warn/fail per check with a concrete fix.",
    inputSchema: { dir: z.string().describe("target project directory") },
  },
  async ({ dir }) =>
    safe(() => {
      const abs = resolve(dir);
      const report = runDoctor(abs, loadConfig(abs));
      return textResult(report, !report.ok);
    }),
);

server.registerTool(
  "detect_verify",
  {
    title: "Infer this project's verify command",
    description: ONLY_ON_REQUEST +
      "Reports the verify command that would be inferred for a directory (npm/pnpm/yarn/bun test, pytest, cargo, go, maven, gradle, make). Useful for confirming what a delegated run will actually be checked against before starting one.",
    inputSchema: { dir: z.string() },
  },
  async ({ dir }) =>
    safe(() => {
      const abs = resolve(dir);
      const detected = inferVerifyCommand(abs);
      return textResult(detected ?? { detected: false, note: "no verify command could be inferred; supply one explicitly" });
    }),
);

server.registerTool(
  "delegate_history",
  {
    title: "Show past delegated runs and their cost",
    description: ONLY_ON_REQUEST +
      "Returns recent delegated runs in this directory plus aggregate totals (tokens, cost, files changed, outcomes) broken down per model and per stop reason. Use it to answer what has already been delegated here, what it cost, and whether a particular model keeps failing.",
    inputSchema: {
      dir: z.string(),
      limit: z.number().int().positive().optional().describe("how many recent runs to return (default 10)"),
      summaryOnly: z.boolean().optional(),
    },
  },
  async ({ dir, limit, summaryOnly }) =>
    safe(() => {
      const abs = resolve(dir);
      const summary = summarizeHistory(abs);
      return textResult(summaryOnly ? summary : { summary, recent: readHistory(abs, limit ?? 10) });
    }),
);

/**
 * Prompts surface as slash commands (`/mcp__opencode-foreman__delegate`). This is the one entry
 * point where the invocation gate is satisfied structurally rather than by model judgment: the user
 * typed the command, so the explicit request is the invocation. It also makes the good path the
 * easy path — a slash command that already carries the verify command and the review discipline,
 * rather than the user having to describe the whole workflow in prose.
 */
server.registerPrompt(
  "delegate",
  {
    title: "Delegate a coding task to a free model",
    description: "Hand an implementation task to OpenCode via opencode-foreman, then review the result against the diff and verify output.",
    argsSchema: {
      task: z.string().describe("what needs to be built or fixed"),
      dir: z.string().optional().describe("target project directory (defaults to the current working directory)"),
      verify: z.string().optional().describe("command that proves it works, e.g. \"npm test\""),
    },
  },
  ({ task, dir, verify }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: [
            `Delegate this task to opencode-foreman rather than implementing it yourself:`,
            "",
            task,
            "",
            `Target directory: ${dir ?? "the current project directory"}.`,
            verify
              ? `Verify with: ${verify}`
              : "If no verify command is configured, call detect_verify first and use what it finds — a delegated run that isn't checked against anything is not finished.",
            "",
            "Act as the foreman: write a precise specification of what should be true when the task is done, but leave the implementation approach to the worker.",
            "When the bundle comes back, review it properly before reporting success — read the diff, check the verify exit code, and read every entry in warnings. The summary field is the worker's own account of itself and can be wrong; the diff and the verify result are the evidence.",
            "If it isn't right, use delegate_continue with a specific correction rather than restating the whole task.",
          ].join("\n"),
        },
      },
    ],
  }),
);

server.registerPrompt(
  "review-delegation",
  {
    title: "Review the last delegated result",
    description: "Audit a delegated run critically against the git diff and verify output before accepting it.",
    argsSchema: { dir: z.string().optional().describe("target project directory") },
  },
  ({ dir }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: [
            `Review the most recent delegated run in ${dir ?? "the current project directory"} and tell me whether to keep it.`,
            "",
            "Use delegate_history to see what ran, and fetch_full_diff if the truncated diff in the bundle isn't enough to judge.",
            "Assess it as a reviewer, not as a summariser: does the change actually do what was asked, does it do anything that wasn't asked, and did the verify command genuinely exercise it?",
            "Call out scope creep, unrelated edits, weakened or deleted tests, and anything touching build or dependency configuration.",
            "End with a clear recommendation: keep it, continue it with a specific correction, or revert it.",
          ].join("\n"),
        },
      },
    ],
  }),
);

server.registerPrompt(
  "foreman-setup",
  {
    title: "Set up delegation for this project",
    description: "Run the environment check and pick a default model for this directory.",
    argsSchema: { dir: z.string().optional().describe("target project directory") },
  },
  ({ dir }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: [
            `Set up opencode-foreman for ${dir ?? "the current project directory"}.`,
            "",
            "Run foreman_doctor and report anything that failed or warned, with the fix.",
            "If no model has been chosen for this directory, call list_models, recommend one, and set it with set_session_defaults once I confirm.",
            "Then tell me what verify command delegated runs will be checked against here.",
          ].join("\n"),
        },
      },
    ],
  }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
