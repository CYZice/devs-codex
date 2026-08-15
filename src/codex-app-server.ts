import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

type JsonRpcId = number | string;
type JsonRpcMessage = {
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export interface CodexObservedTurn {
  id?: string;
  status?: string;
  error?: string;
}

const ALLOWED_METHODS = new Set(["thread/list", "thread/read", "thread/resume", "turn/start"]);
const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
]);
const DEFAULT_TIMEOUT_MS = 30_000;

export class CodexAppServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexAppServerError";
  }
}

export interface CodexTurnInput {
  type: "text";
  text: string;
}

/** Codex App Server client with a narrow thread discovery, read, resume, and turn-start surface. */
export class CodexAppServerClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | undefined;
  private initialized = false;
  private closing = false;
  private nextId = 1;
  private lineBuffer = "";
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly observedTurns = new Map<string, CodexObservedTurn[]>();
  private readonly pendingApprovals = new Set<string>();
  private readonly approvalRequests = new Map<JsonRpcId, string>();

  constructor(
    private readonly command = process.platform === "win32" ? "codex.cmd" : "codex",
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  async listThreads(limit = 20): Promise<unknown> {
    return this.request("thread/list", {
      limit,
      sortKey: "updated_at",
      sortDirection: "desc",
    });
  }

  async readThread(threadId: string): Promise<unknown> {
    return this.request("thread/read", {
      threadId,
      includeTurns: true,
    });
  }

  async resumeThread(threadId: string): Promise<unknown> {
    return this.request("thread/resume", { threadId });
  }

  async startTurn(input: {
    threadId: string;
    items: CodexTurnInput[];
  }): Promise<unknown> {
    const result = await this.request("turn/start", {
      threadId: input.threadId,
      input: input.items,
    });
    this.observeTurn(input.threadId, turnFromValue(result));
    return result;
  }

  getObservedTurn(threadId: string, turnId?: string): CodexObservedTurn | undefined {
    const turns = this.observedTurns.get(threadId) ?? [];
    return turnId ? turns.find((turn) => turn.id === turnId) : turns.at(-1);
  }

  isWaitingForApproval(threadId: string, turnId?: string): boolean {
    if (turnId && this.pendingApprovals.has(approvalKey(threadId, turnId))) return true;
    return this.pendingApprovals.has(approvalKey(threadId));
  }

  async close(): Promise<void> {
    this.closing = true;
    this.initialized = false;
    this.pendingApprovals.clear();
    this.approvalRequests.clear();
    this.observedTurns.clear();
    this.rejectPending(new CodexAppServerError("Codex app-server client closed."));

    const child = this.child;
    this.child = null;
    if (!child) return;

    try {
      child.stdin.end();
    } catch {
      // The process may already have closed stdin.
    }

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // Best effort shutdown.
        }
        resolve();
      }, 500);
      timer.unref?.();
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async request(method: string, params: unknown): Promise<unknown> {
    if (!ALLOWED_METHODS.has(method)) {
      throw new CodexAppServerError(`Codex app-server client rejected RPC method: ${method}`);
    }
    await this.ensureStarted();
    return this.requestStarted(method, params);
  }

  private async ensureStarted(): Promise<void> {
    if (this.initialized) return;
    if (this.closing) {
      throw new CodexAppServerError("Codex app-server client is closed.");
    }
    if (this.startPromise) return this.startPromise;

    const start = this.startInternal();
    this.startPromise = start;
    try {
      await start;
    } finally {
      if (this.startPromise === start) this.startPromise = undefined;
    }
  }

  private async startInternal(): Promise<void> {
    const shell = process.platform === "win32" || this.command.toLowerCase().endsWith(".cmd");
    const child = spawn(this.command, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
      shell,
    });
    this.child = child;
    this.lineBuffer = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.consumeStdout(chunk));
    child.stderr.on("data", () => undefined);
    child.on("error", (error) => {
      this.rejectPending(new CodexAppServerError(`Codex app-server failed: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      this.initialized = false;
      if (this.child === child) this.child = null;
      if (!this.closing) {
        this.rejectPending(
          new CodexAppServerError(
            `Codex app-server exited${code === null ? "" : ` with code ${code}`}${signal ? ` after ${signal}` : ""}.`,
          ),
        );
      }
    });

    try {
      await this.requestStarted("initialize", {
        clientInfo: { name: "devcodex-mcp", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      this.send({ method: "initialized", params: {} });
      this.initialized = true;
    } catch (error) {
      if (this.child === child) this.child = null;
      try {
        child.kill();
      } catch {
        // Best effort cleanup after startup failure.
      }
      throw error;
    }
  }

  private requestStarted(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    const child = this.child;
    if (!child?.stdin.writable) {
      throw new CodexAppServerError("Codex app-server stdio is not connected.");
    }

    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CodexAppServerError(`Codex app-server timeout: ${method}`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });

    try {
      this.send({ id, method, params });
    } catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return result;
  }

  private send(message: JsonRpcMessage): void {
    const child = this.child;
    if (!child?.stdin.writable) {
      throw new CodexAppServerError("Codex app-server stdio is not connected.");
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private consumeStdout(chunk: string): void {
    this.lineBuffer += chunk;
    for (;;) {
      const newline = this.lineBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.lineBuffer.slice(0, newline).trim();
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (!line) continue;

      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        continue;
      }

      if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) {
          pending.reject(
            new CodexAppServerError(
              `Codex app-server RPC error ${message.error.code ?? "unknown"}: ${message.error.message ?? "unknown error"}`,
            ),
          );
        } else {
          pending.resolve(message.result);
        }
        continue;
      }

      if (message.method && message.id !== undefined) {
        if (APPROVAL_METHODS.has(message.method)) {
          this.observeApproval(message.id, message.params);
          // Leave the request pending. DevCodex does not approve, deny, or change the thread's policy.
          continue;
        }

        try {
          this.send({
            id: message.id,
            error: {
              code: -32601,
              message: `DevCodex does not implement Codex server request: ${message.method}`,
            },
          });
        } catch {
          // The process may be closing.
        }
        continue;
      }

      if (message.method === "turn/started" || message.method === "turn/completed") {
        const params = asRecord(message.params);
        const threadId = stringValue(params?.threadId);
        const turn = turnFromValue(params?.turn);
        if (threadId) this.observeTurn(threadId, turn);
      } else if (message.method === "serverRequest/resolved") {
        const params = asRecord(message.params);
        const requestId = jsonRpcIdValue(params?.requestId);
        if (requestId !== undefined) {
          const key = this.approvalRequests.get(requestId);
          if (key) this.pendingApprovals.delete(key);
          this.approvalRequests.delete(requestId);
        }
      }
    }
  }

  private observeApproval(requestId: JsonRpcId, value: unknown): void {
    const params = asRecord(value);
    const threadId = stringValue(params?.threadId ?? params?.conversationId);
    if (!threadId) return;
    const key = approvalKey(threadId, stringValue(params?.turnId));
    this.pendingApprovals.add(key);
    this.approvalRequests.set(requestId, key);
  }

  private observeTurn(threadId: string, turn: CodexObservedTurn | undefined): void {
    if (!turn || (!turn.id && !turn.status && !turn.error)) return;
    const turns = this.observedTurns.get(threadId) ?? [];
    const index = turn.id ? turns.findIndex((candidate) => candidate.id === turn.id) : -1;
    if (index >= 0) turns[index] = { ...turns[index], ...turn };
    else turns.push(turn);
    this.observedTurns.set(threadId, turns.slice(-20));

    if (turn.status && turn.status !== "inProgress") {
      const keys = new Set([approvalKey(threadId), turn.id ? approvalKey(threadId, turn.id) : undefined]);
      for (const key of keys) {
        if (!key) continue;
        this.pendingApprovals.delete(key);
        for (const [requestId, requestKey] of this.approvalRequests) {
          if (requestKey === key) this.approvalRequests.delete(requestId);
        }
      }
    }
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

function approvalKey(threadId: string, turnId?: string): string {
  return `${threadId}\u0000${turnId ?? "*"}`;
}

function turnFromValue(value: unknown): CodexObservedTurn | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const turn = asRecord(record.turn) ?? record;
  const error = asRecord(turn.error);
  const id = stringValue(turn.id);
  const status = stringValue(turn.status);
  const errorMessage = stringValue(error?.message ?? turn.error);
  return {
    ...(id ? { id } : {}),
    ...(status ? { status } : {}),
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function jsonRpcIdValue(value: unknown): JsonRpcId | undefined {
  return typeof value === "number" || typeof value === "string" ? value : undefined;
}

/** Backward-compatible name for callers that only use the read methods. */
export { CodexAppServerClient as CodexAppServerReadClient };
export { CodexAppServerError as CodexAppServerReadError };
