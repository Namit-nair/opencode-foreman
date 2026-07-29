#!/usr/bin/env node
import { Command } from "commander";
import { resolve } from "node:path";
import { loadConfig, saveUserConfig } from "./core/config.js";
import { listFreeModels, listModels, listAgents, setSessionDefaults, getSessionDefaults } from "./core/models.js";
import { delegateTask, delegateContinue, delegateRevert, loadCheckpoints } from "./core/delegate.js";
import { inferVerifyCommand } from "./core/detect.js";
import { readHistory, summarizeHistory } from "./core/history.js";
import { runDoctor } from "./core/doctor.js";

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

const program = new Command();
program.name("opencode-foreman").description(
  "Lets Claude plan and validate coding tasks while OpenCode CLI (driven by a free model) does the implementation.",
);

program
  .command("run")
  .description("delegate a new coding task to OpenCode")
  .argument("<task...>", "task description")
  .option("--dir <dir>", "target directory", process.cwd())
  .option("--verify <cmd>", "verification command (e.g. \"npm test\")")
  .option("--no-auto-verify", "do not infer a verify command when none is given")
  .option("--context <text>", "supporting background for the worker (file paths, snippets, constraints)")
  .option("--model <id>", "model id, e.g. opencode/deepseek-v4-flash-free")
  .option("--agent <name>", "agent to use (default: build)")
  .option("--variant <effort>", "reasoning effort, e.g. minimal/high/max")
  .option("--title <title>", "session title")
  .option("--max-attempts <n>", "enable internal auto-retry up to n attempts", (v) => parseInt(v, 10))
  .action(async (taskParts: string[], opts) => {
    const dir = resolve(opts.dir);
    const config = { ...loadConfig(dir), autoVerify: opts.autoVerify !== false };
    const bundle = await delegateTask(
      {
        task: taskParts.join(" "),
        dir,
        context: opts.context,
        verify: opts.verify,
        model: opts.model,
        agent: opts.agent,
        variant: opts.variant,
        title: opts.title,
        maxAttempts: opts.maxAttempts,
      },
      config,
    );
    printJson(bundle);
    process.exitCode = bundle.ok ? 0 : 1;
  });

program
  .command("continue")
  .description("resume a delegated session with a follow-up message")
  .argument("<message...>", "follow-up message")
  .requiredOption("--session <id>", "session id to resume")
  .option("--dir <dir>", "target directory", process.cwd())
  .option("--verify <cmd>", "verification command")
  .option("--model <id>", "override model for this call")
  .option("--agent <name>", "override agent for this call")
  .option("--variant <effort>", "override reasoning effort for this call")
  .action(async (messageParts: string[], opts) => {
    const dir = resolve(opts.dir);
    const config = loadConfig(dir);
    const bundle = await delegateContinue(
      {
        sessionId: opts.session,
        dir,
        message: messageParts.join(" "),
        verify: opts.verify,
        model: opts.model,
        agent: opts.agent,
        variant: opts.variant,
      },
      config,
    );
    printJson(bundle);
    process.exitCode = bundle.ok ? 0 : 1;
  });

program
  .command("status")
  .description("show the last known checkpoint state for a session")
  .requiredOption("--session <id>", "session id")
  .option("--dir <dir>", "target directory", process.cwd())
  .action((opts) => {
    const dir = resolve(opts.dir);
    const store = loadCheckpoints(dir);
    const record = store[opts.session];
    if (!record) {
      printJson({ found: false, note: "no checkpoint recorded for this session in this directory" });
      return;
    }
    printJson({ found: true, ...record });
  });

program
  .command("revert")
  .description("revert the target directory to a checkpoint")
  .option("--dir <dir>", "target directory", process.cwd())
  .option("--session <id>", "revert to this session's initial checkpoint")
  .option("--checkpoint <ref>", "revert to a specific checkpoint commit hash")
  .action((opts) => {
    const dir = resolve(opts.dir);
    const result = delegateRevert(dir, { sessionId: opts.session, checkpointRef: opts.checkpoint });
    printJson(result);
    process.exitCode = result.ok ? 0 : 1;
  });

program
  .command("doctor")
  .description("check that everything opencode-foreman depends on is present and configured")
  .option("--dir <dir>", "target directory", process.cwd())
  .action((opts) => {
    const dir = resolve(opts.dir);
    const report = runDoctor(dir, loadConfig(dir));
    printJson(report);
    process.exitCode = report.ok ? 0 : 1;
  });

program
  .command("history")
  .description("show recent delegated runs, with token and cost totals")
  .option("--dir <dir>", "target directory", process.cwd())
  .option("-n, --limit <n>", "number of recent runs to show", (v) => parseInt(v, 10), 10)
  .option("--summary", "show only the aggregate summary")
  .action((opts) => {
    const dir = resolve(opts.dir);
    const summary = summarizeHistory(dir);
    if (opts.summary) {
      printJson(summary);
      return;
    }
    printJson({ summary, recent: readHistory(dir, opts.limit) });
  });

program
  .command("detect")
  .description("show the verify command that would be inferred for a directory")
  .option("--dir <dir>", "target directory", process.cwd())
  .action((opts) => {
    const dir = resolve(opts.dir);
    const detected = inferVerifyCommand(dir);
    printJson(detected ? { dir, ...detected } : { dir, detected: false, note: "no verify command could be inferred" });
  });

program
  .command("models")
  .description("list available models")
  .option("--all", "show all models, not just free ones")
  .action((opts) => {
    printJson(opts.all ? listModels() : listFreeModels());
  });

program
  .command("agents")
  .description("list available agents")
  .action(() => {
    printJson(listAgents());
  });

program
  .command("set-model")
  .description("set the session default model (and optionally agent/variant) for a directory")
  .argument("<modelId>", "model id, e.g. opencode/deepseek-v4-flash-free")
  .option("--dir <dir>", "target directory", process.cwd())
  .option("--agent <name>", "default agent")
  .option("--variant <effort>", "default reasoning effort")
  .option("--global", "also save as the global user default")
  .action((modelId: string, opts) => {
    const dir = resolve(opts.dir);
    const defaults = setSessionDefaults(dir, { model: modelId, agent: opts.agent, variant: opts.variant });
    if (opts.global) saveUserConfig({ preferredModels: [modelId] });
    printJson({ dir, defaults });
  });

program
  .command("defaults")
  .description("show the current session defaults for a directory")
  .option("--dir <dir>", "target directory", process.cwd())
  .action((opts) => {
    printJson(getSessionDefaults(resolve(opts.dir)));
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
