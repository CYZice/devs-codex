import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Result } from "better-result";
import { CodexMobileBridgeClient, normalizeCodexMobileUrl } from "./codex-mobile-bridge.js";
import { sandboxFor, sandboxPolicyFor } from "./local-agent-codex.js";
import {
  AgentProviderCancelledError, AgentProviderExecutionError,
  AgentProviderProtocolError, AgentProviderUnavailableError, captureAgentProviderResult,
} from "./local-agent-errors.js";
import type { LocalAgentDriver, LocalAgentRuntime, LocalAgentRuntimeContext, LocalAgentRunInput, LocalAgentRunCallbacks, LocalAgentRunResult } from "./local-agent-runtime.js";

/** A client of Mobile's runtime. It never owns or stops the shared App Server. */
export class CodexMobileAgentDriver implements LocalAgentDriver {
  readonly provider = "codex" as const;
  readonly idleTimeoutMs = 120_000;
  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly pollMs = 2_000,
  ) {}
  runtimeKey(context: LocalAgentRuntimeContext): string {
    return `codex-mobile:${this.env.DEVSPACE_CODEX_MOBILE_URL ?? "http://127.0.0.1:5900"}:${context.agentId}`;
  }
  async createRuntime(_context: LocalAgentRuntimeContext) {
    return Result.ok(new MobileAgentRuntime(
      this.env.DEVSPACE_CODEX_MOBILE_URL ?? "http://127.0.0.1:5900", this.fetchImpl, this.pollMs,
    ));
  }
}

class MobileAgentRuntime implements LocalAgentRuntime {
  readonly provider = "codex" as const;
  private readonly baseUrl: URL;
  private readonly bridge: CodexMobileBridgeClient;
  private closed = false;
  private active?: Promise<unknown>;
  private readonly cancellation = new AbortController();
  constructor(baseUrl: string, private readonly fetchImpl: typeof fetch, private readonly pollMs: number) {
    this.baseUrl = normalizeCodexMobileUrl(baseUrl);
    this.bridge = new CodexMobileBridgeClient(baseUrl, 30_000, fetchImpl);
  }
  isAlive(): boolean { return !this.closed; }
  // This client creates no subscription. Mobile owns thread retention.
  async releaseSession(_id: string): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
    this.cancellation.abort();
    await this.active;
  }
  run(input: LocalAgentRunInput, callbacks?: LocalAgentRunCallbacks) {
    const result = captureAgentProviderResult({
      provider: this.provider, operation: "run",
      run: () => this.runTurn(input, callbacks),
    });
    this.active = result;
    return result;
  }
  private cancelled(): void {
    if (this.closed) throw new AgentProviderCancelledError({
      provider: "codex", code: "PROVIDER_CANCELLED", operation: "run", retryable: false,
      message: "DevSpace Codex task was cancelled; the shared Mobile runtime remains running.",
    });
  }
  private async runTurn(input: LocalAgentRunInput, callbacks?: LocalAgentRunCallbacks): Promise<LocalAgentRunResult> {
    this.cancelled();
    const opened = record(await this.rpc(input.providerSessionId ? "thread/resume" : "thread/start", {
      ...(input.providerSessionId ? { threadId: input.providerSessionId } : {}),
      cwd: input.workspaceRoot, approvalPolicy: "never", sandbox: sandboxFor(input.writeMode),
      ...(input.model ? { model: input.model } : {}),
    }));
    const threadId = text(record(opened.thread).id);
    if (!threadId) throw protocolError("Codex Mobile did not return a thread id.");
    await callbacks?.onSessionId?.(threadId);
    this.cancelled();
    let turnId: string | undefined;
    let finished = false;
    try {
      const started = record(await this.rpc("turn/start", {
        threadId, input: [{ type: "text", text: input.prompt }],
        approvalPolicy: "never", sandboxPolicy: sandboxPolicyFor(input.writeMode),
        ...(input.model ? { model: input.model } : {}),
        ...(input.thinking ? { effort: input.thinking } : {}),
      }));
      turnId = text(record(started.turn).id);
      if (!turnId) throw protocolError("Codex Mobile did not return a turn id.");
      while (true) {
        this.cancelled();
        try { await delay(this.pollMs, undefined, { signal: this.cancellation.signal }); }
        catch (error) { this.cancelled(); throw error; }
        const status = await this.bridge.turnStatus(threadId, turnId);
        if (status.state === "failed" || status.state === "interrupted") {
          finished = true;
          if (status.state === "interrupted") throw new AgentProviderCancelledError({
            provider: "codex", code: "PROVIDER_CANCELLED", operation: "run", retryable: false,
            message: "Codex task was interrupted.",
          });
          throw new AgentProviderExecutionError({ provider: "codex", code: "PROVIDER_EXECUTION_ERROR",
            operation: "run", retryable: false, message: status.error ?? "Codex task failed." });
        }
        if (status.state === "completed") { finished = true; break; }
      }
      const read = record(await this.bridge.readThread(threadId));
      const turns = record(read.thread).turns;
      const turn = Array.isArray(turns) ? turns.map(record).find((entry) => entry.id === turnId) : undefined;
      const items: unknown[] = Array.isArray(turn?.items) ? turn.items : [];
      const messages = items.map(record).filter((item) => item.type === "agentMessage" || item.type === "agent_message");
      const finalResponse = text(messages.at(-1)?.text);
      if (!finalResponse) throw protocolError("Completed Codex turn has no assistant response.");
      return { provider: "codex", providerSessionId: threadId, finalResponse, items };
    } finally {
      // Only this task's exact turn may be cancelled, never the process or other threads.
      if (!finished && turnId) {
        try { await this.bridge.interrupt(threadId, turnId); }
        catch (error) { console.warn("DevSpace could not interrupt its Codex turn:", error instanceof Error ? error.message : String(error)); }
      }
    }
  }
  private async rpc(method: string, params: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(new URL("/codex-api/rpc", this.baseUrl), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ method, params, requestId: randomUUID() }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (cause) {
      throw new AgentProviderUnavailableError({ provider: "codex", code: "PROVIDER_UNAVAILABLE",
        operation: method, retryable: true, cause, message: "Codex Mobile is unavailable. Start Mobile before running a Codex agent." });
    }
    const payload = record(await response.json());
    if (response.status !== 200 || !("result" in payload)) throw protocolError(
      `Codex Mobile ${method} failed (HTTP ${response.status}): ${text(payload.error) ?? "missing result"}`,
    );
    return payload.result;
  }
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value.trim() : undefined; }
function protocolError(message: string) {
  return new AgentProviderProtocolError({ provider: "codex", code: "PROVIDER_PROTOCOL_ERROR", operation: "run", retryable: false, message });
}
