/**
 * The no-autonomous-use guarantee has three independent layers, and this file is only the first:
 *
 *   1. Model judgment   — the text below, which tells the calling model when it may and may not act.
 *   2. Protocol surface — MCP prompts (slash commands), where invocation is explicit by construction.
 *   3. Hard enforcement — the user's own `"ask": ["mcp__opencode-foreman__*"]` permission rule,
 *                         which prompts for approval regardless of what the model decides.
 *
 * Layer 1 alone is advisory. It is written to fail in the safe direction: the cost of not
 * delegating when it would have been welcome is a few of Claude's own tokens, while the cost of
 * delegating unasked is an unexpected model rewriting someone's working tree.
 */

const TRIGGERS = [
  '"delegate this"',
  '"offload this"',
  '"hand this off"',
  '"use opencode"',
  '"use the foreman"',
  '"let the free model do it"',
  '"don\'t burn your tokens on this"',
  '"get opencode to write it"',
].join(", ");

export const INVOCATION_GATE =
  "INVOCATION GATE — ONLY call this tool if the user has, earlier in this same conversation, explicitly asked for work to be delegated to opencode-foreman, OpenCode, or an equivalent free-model coding tool. " +
  `Phrases that count as that request include: ${TRIGGERS}, or naming this tool directly. ` +
  "A single go-ahead covers the rest of the conversation — once given, do not re-ask or re-confirm before each individual call. " +
  "Absent such a request, do NOT call this tool: not to save your own tokens, not because the task looks large or repetitive, not as a fallback when something else fails, and not because the user seems frustrated with your progress. Write the code yourself instead. ";

export const SERVER_INSTRUCTIONS = `opencode-foreman delegates implementation work to the OpenCode CLI driven by a free model, then hands back a result checked against a real git diff and a real verify command.

WHEN TO USE IT
Only when the user has explicitly asked for delegation in this conversation — see the invocation gate on every tool. This server is deliberately opt-in: it spawns another coding agent with write access to the user's working tree, so an unrequested call is a real cost to them, not a neutral one. Never reach for it on your own initiative.

ONCE THE USER HAS ASKED
Treat that as standing permission for the rest of the conversation and stop re-confirming. The effective loop is:

  1. foreman_doctor once, if anything looks misconfigured or a call fails oddly.
  2. list_models -> set_session_defaults, if no model has been chosen for the directory yet.
  3. delegate_task with a precise task, a verify command, and any supporting context.
  4. Read the returned bundle and judge it. delegate_continue to correct, or delegate_revert to undo.

YOUR JOB IN THE LOOP
You are the foreman, not the bricklayer. Write a specification precise enough to be checked — what should be true when it is done — and leave the implementation approach to the worker. Then actually review what comes back.

The bundle is evidence, not a report. changedFiles, fileStats, diffStats and the verify result come from git and from running the command; only 'summary' is the worker's own account of itself, and it can be wrong. A bundle with ok:true and an empty diff means nothing happened. Check warnings — they flag exactly the cases where the evidence is weaker than it looks, such as a verify command that was inferred rather than given, or a run that edited the tooling the verify command depends on.`;
