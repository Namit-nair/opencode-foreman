export interface ModelInfo {
  id: string;
  provider: string;
  free: boolean;
}

export interface AgentInfo {
  name: string;
  kind: "primary" | "subagent";
}

export interface SessionDefaults {
  model?: string;
  agent?: string;
  variant?: string;
}

export interface RunTarget {
  dir: string;
  model?: string;
  agent?: string;
  variant?: string;
  sessionId?: string;
  fork?: boolean;
  title?: string;
  timeoutMs: number;
  noOutputTimeoutMs: number;
  env: NodeJS.ProcessEnv;
}

export type OpenCodePartType =
  | "step-start"
  | "step-finish"
  | "text"
  | "tool"
  | (string & {});

export interface OpenCodeEvent {
  type: string;
  timestamp: number;
  sessionID: string;
  part: {
    type: OpenCodePartType;
    id: string;
    messageID?: string;
    sessionID?: string;
    text?: string;
    tool?: string;
    callID?: string;
    reason?: string;
    state?: {
      status: string;
      input?: unknown;
      output?: string;
      metadata?: Record<string, unknown>;
      title?: string;
      time?: { start: number; end: number };
    };
    tokens?: {
      total: number;
      input: number;
      output: number;
      reasoning: number;
      cache: { write: number; read: number };
    };
    cost?: number;
    [key: string]: unknown;
  };
}

export interface ParsedRunResult {
  sessionId: string | null;
  finalText: string | null;
  toolCalls: Array<{ tool: string; status: string; summary?: string }>;
  changedFiles: string[];
  raw: OpenCodeEvent[];
  parseErrors: string[];
  timedOut: boolean;
  noOutputTimedOut: boolean;
  exitCode: number | null;
}

export interface VerifyResult {
  ran: boolean;
  command?: string;
  /** Where the command came from — an inferred one is a best-effort guess, not a caller guarantee. */
  source?: "explicit" | "config" | "inferred";
  exitCode: number | null;
  outputTail: string;
  timedOut: boolean;
}

export interface DelegateBundle {
  sessionId: string | null;
  ok: boolean;
  summary: string | null;
  changedFiles: string[];
  fileStats: FileChangeSummary[];
  diffStats: DiffStats;
  verify: VerifyResult | null;
  diffTruncated: string;
  diffFullHandle: string | null;
  attempt: number;
  model: string | null;
  agent: string | null;
  tokens: TokenUsage | null;
  cost: number | null;
  /** Cumulative tokens/cost across every attempt in this delegation, not just the final one. */
  spend: { tokens: number; cost: number; attempts: number };
  stopReason:
    | "verify_passed"
    | "no_verify_ran"
    | "max_attempts"
    | "no_progress"
    | "oscillation"
    | "timeout"
    | "budget_exceeded"
    | "model_error"
    | "needs_model_choice"
    | "denied_dir"
    | "locked"
    | null;
  warnings: string[];
}

export interface DelegateConfig {
  timeoutMs: number;
  noOutputTimeoutMs: number;
  maxAttempts: number;
  maxModelFallbacks: number;
  /** Stop retrying once a single delegation has cumulatively cost this much (USD). 0 disables. */
  maxCostUsd: number;
  /** Stop retrying once a single delegation has cumulatively used this many tokens. 0 disables. */
  maxTokensPerTask: number;
  diffTruncateLines: number;
  verify?: string;
  /** When no verify command is supplied, infer one from the project layout (test/build only). */
  autoVerify: boolean;
  denyList: string[];
  allowedRoot?: string;
  defaultAgent: string;
  /** Reasoning effort passed to OpenCode's --variant, applied unless a call/session overrides it. */
  defaultVariant: string;
  pure: boolean;
  preferredModels: string[];
}

export interface TokenUsage {
  total: number;
  input: number;
  output: number;
  reasoning: number;
  cache: { write: number; read: number };
}

export interface DiffStats {
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface FileChangeSummary {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  binary: boolean;
}
