# opencode-delegate

Lets Claude (in Claude Code / Cowork) plan and validate coding tasks while [OpenCode CLI](https://opencode.ai),
driven by a free model, does the actual implementation. Claude spends tokens on writing a tight task
spec and judging a compact result — not on the heavy code-writing itself.

Ships as both a CLI and an MCP stdio server.

## How it works

1. You (or Claude) delegate a task + an optional verify command (e.g. `npm test`) to a target directory.
2. The tool checkpoints the directory with git, ensures safety guardrails are in place, then runs
   `opencode run` non-interactively against your chosen free model.
3. It independently diffs the directory (git) and runs your verify command — it does **not** trust the
   agent's own claims about what it did.
4. It returns a compact bundle: summary, changed files, verify result, a truncated diff (with the full
   diff available on demand). Claude reads this and decides whether to accept, ask for a fix
   (`continue`, optionally with a different model/agent/effort), or revert.

## Install

```
npm install
npm run build
npm link   # exposes `opencode-delegate` and `opencode-delegate-mcp` on PATH
```

Requires [OpenCode CLI](https://opencode.ai) installed and reachable on PATH. Free OpenCode Zen models
work with no extra setup; `openrouter/*` models require `OPENROUTER_API_KEY` in the environment.

## CLI

```
opencode-delegate models                 # list free models available right now
opencode-delegate agents                 # list agents (build, plan, ...)
opencode-delegate set-model <id> --dir <dir> [--agent build] [--variant high]

opencode-delegate run "<task>" --dir <dir> [--verify "npm test"] [--model <id>] [--max-attempts 3]
opencode-delegate continue "<message>" --session <id> --dir <dir> [--model <id>]
opencode-delegate status --session <id> --dir <dir>
opencode-delegate revert --dir <dir> [--session <id> | --checkpoint <commit>]
```

Every command prints a JSON result and exits non-zero on failure.

## MCP server

Add to your MCP client config (e.g. Claude Code):

```json
{
  "mcpServers": {
    "opencode-delegate": {
      "command": "opencode-delegate-mcp"
    }
  }
}
```

Tools: `list_models`, `list_agents`, `set_session_defaults`, `get_session_defaults`, `delegate_task`,
`delegate_continue`, `delegate_status`, `delegate_revert`, `fetch_full_diff`.

If no model has been chosen yet for a directory, `delegate_task` returns a prompt listing available
free models instead of running — call `set_session_defaults` once, then subsequent calls in that
directory reuse it silently. Every call can still override `model`/`agent`/`variant` for just that call.

## Config

Layered: built-in defaults → `~/.opencode-delegate/config.json` → `<dir>/.opencode-delegate.json` →
session defaults → per-call overrides. Keys: `timeoutMs`, `noOutputTimeoutMs`, `maxAttempts`,
`diffTruncateLines`, `verify`, `denyList`, `allowedRoot`, `defaultAgent`, `pure`.

## Safety

- Every delegated run is git-checkpointed first; `revert` restores the directory to that exact state
  in one command (including deleting files the agent newly created).
- `opencode.json` in the target directory gets a merged-in deny list (`rm -rf`, `git push`,
  `npm publish`, `sudo`, etc.), plus `doom_loop: deny` and `external_directory: deny` — these hold even
  under `--auto`, since `--auto` only auto-approves rules that would otherwise ask.
- Refuses to operate on filesystem/system roots or the bare home directory.
- Known secret shapes (and any explicitly-known secret values, e.g. `OPENROUTER_API_KEY`) are redacted
  from everything returned to Claude.
- A wall-clock timeout and a no-output watchdog kill hung runs; an internal auto-retry loop (opt-in via
  `maxAttempts`) detects no-progress and oscillating diffs and stops instead of looping forever.
