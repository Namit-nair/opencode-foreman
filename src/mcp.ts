#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, existsSync } from "node:fs";
import { resolve, basename } from "node:path";
import { loadConfig } from "./core/config.js";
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

const server = new McpServer({ name: "opencode-foreman", version: "0.1.0" });

// Prepended to every tool description below. This is the model-judgment layer of the
// no-autonomous-use guarantee — the hard enforcement is the permission gate the user configures
// in their own settings.json (`"ask": ["mcp__opencode-foreman__*"]`), which forces an approval
// prompt on every call regardless of what Claude decides. This text is the belt to that gate's
// suspenders: it tells the calling model not to even attempt it unprompted — but a single go-ahead
// covers the rest of that chat, so it shouldn't re-confirm before every individual call either.
const ONLY_ON_REQUEST =
  "ONLY call this when the user has explicitly asked, earlier in this same chat, to delegate/offload work to opencode-foreman (or an equivalent free-model coding tool). That go-ahead covers the rest of the chat — do not re-ask or re-confirm before each individual call once it's been given. Never call it autonomously, speculatively, or just to save your own tokens in a chat where it hasn't been asked for at all. ";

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

const transport = new StdioServerTransport();
await server.connect(transport);
