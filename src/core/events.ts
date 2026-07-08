import type { OpenCodeEvent, ParsedRunResult } from "./types.js";

const FILE_PATH_KEYS = ["filePath", "file", "path"];

function extractFilePath(part: OpenCodeEvent["part"]): string | null {
  const input = part.state?.input as Record<string, unknown> | undefined;
  if (input) {
    for (const key of FILE_PATH_KEYS) {
      const value = input[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  const metadata = part.state?.metadata as Record<string, unknown> | undefined;
  if (metadata) {
    for (const key of ["filepath", "filePath", "path"]) {
      const value = metadata[key];
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return null;
}

const WRITE_LIKE_TOOLS = new Set(["write", "edit", "patch", "multiedit"]);

export class EventStreamParser {
  private sessionId: string | null = null;
  private textParts: string[] = [];
  private toolCalls: ParsedRunResult["toolCalls"] = [];
  private changedFiles = new Set<string>();
  private raw: OpenCodeEvent[] = [];
  private parseErrors: string[] = [];
  private buffer = "";

  /** Feed a raw stdout chunk (may contain partial lines). */
  feed(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) this.feedLine(line);
  }

  /** Call after the stream ends to flush any trailing unterminated line. */
  end(): void {
    if (this.buffer.trim().length > 0) this.feedLine(this.buffer);
    this.buffer = "";
  }

  private feedLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let event: OpenCodeEvent;
    try {
      event = JSON.parse(trimmed) as OpenCodeEvent;
    } catch {
      this.parseErrors.push(trimmed.slice(0, 300));
      return;
    }
    this.raw.push(event);
    this.applyEvent(event);
  }

  private applyEvent(event: OpenCodeEvent): void {
    if (!this.sessionId && event.sessionID) this.sessionId = event.sessionID;
    const part = event.part;
    if (!part) return;

    if (part.type === "text" && typeof part.text === "string") {
      this.textParts.push(part.text);
    } else if (part.type === "tool") {
      const status = part.state?.status ?? "unknown";
      const tool = part.tool ?? "unknown";
      let summary: string | undefined;
      const output = part.state?.output;
      if (typeof output === "string") summary = output.slice(0, 200);
      this.toolCalls.push({ tool, status, summary });

      // A file is "changed" only when a write-like tool actually completed; the old `||` recorded
      // every completed read/grep/glob as a change too. (Advisory only — the bundle's authoritative
      // changed-file list comes from git diff, not this set — but keep it honest.)
      if (WRITE_LIKE_TOOLS.has(tool) && status === "completed") {
        const filePath = extractFilePath(part);
        if (filePath) this.changedFiles.add(filePath);
      }
    }
  }

  result(partial: {
    timedOut: boolean;
    noOutputTimedOut: boolean;
    exitCode: number | null;
  }): ParsedRunResult {
    return {
      sessionId: this.sessionId,
      finalText: this.textParts.length > 0 ? this.textParts.join("\n\n") : null,
      toolCalls: this.toolCalls,
      changedFiles: [...this.changedFiles],
      raw: this.raw,
      parseErrors: this.parseErrors,
      timedOut: partial.timedOut,
      noOutputTimedOut: partial.noOutputTimedOut,
      exitCode: partial.exitCode,
    };
  }
}
