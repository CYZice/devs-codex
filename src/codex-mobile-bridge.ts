const DEFAULT_CODEX_MOBILE_URL = "http://127.0.0.1:5900";
const DEFAULT_TIMEOUT_MS = 30_000;
const BRIDGE_PREFIX = "/codex-api/integrations/devcodex/v2";

export type CodexBridgeErrorCode =
  | "THREAD_NOT_FOUND"
  | "WORKSPACE_NOT_FOUND"
  | "THREAD_BUSY"
  | "NO_ACTIVE_TURN"
  | "TURN_NOT_FOUND"
  | "TURN_NOT_ACTIVE"
  | "INVALID_TARGET"
  | "INVALID_MODE"
  | "INVALID_ARGUMENT"
  | "STEER_NOT_SUPPORTED"
  | "INTERRUPT_NOT_SUPPORTED"
  | "CODEX_MOBILE_UNAVAILABLE"
  | "APP_SERVER_UNAVAILABLE";

export type CodexTurnState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "waiting_approval"
  | "interrupt_requested"
  | "unknown";

export interface CodexDispatchRequest {
  message: string;
  target:
    | { type: "new"; cwd: string }
    | { type: "thread"; threadId: string };
  mode: "start" | "queue" | "steer";
}

export interface CodexDispatchResult {
  threadId: string;
  turnId?: string;
  cwd?: string;
  state: CodexTurnState;
}

export interface CodexTurnStatusResult extends CodexDispatchResult {
  error?: string;
  queuedCount?: number;
}

export interface CodexMobileBridgeApi {
  listThreads(input?: { limit?: number; cwd?: string }): Promise<unknown>;
  readThread(threadId: string): Promise<unknown>;
  dispatch(input: CodexDispatchRequest): Promise<CodexDispatchResult>;
  turnStatus(threadId: string, turnId?: string): Promise<CodexTurnStatusResult>;
  interrupt(threadId: string, turnId: string): Promise<CodexTurnStatusResult>;
  close(): Promise<void>;
}

export class CodexMobileBridgeError extends Error {
  constructor(
    readonly code: CodexBridgeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CodexMobileBridgeError";
  }
}

export class CodexMobileBridgeClient implements CodexMobileBridgeApi {
  private readonly baseUrl: URL;

  constructor(
    baseUrl = process.env.DEVSPACE_CODEX_MOBILE_URL ?? DEFAULT_CODEX_MOBILE_URL,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = normalizeCodexMobileUrl(baseUrl);
  }

  async listThreads(input: { limit?: number; cwd?: string } = {}): Promise<unknown> {
    const params = new URLSearchParams({ limit: String(input.limit ?? 20) });
    if (input.cwd?.trim()) params.set("cwd", input.cwd.trim());
    const payload = await this.request(`${BRIDGE_PREFIX}/threads?${params.toString()}`);
    return requiredEnvelopeValue(payload, "result");
  }

  async readThread(threadId: string): Promise<unknown> {
    const normalizedThreadId = requiredText(threadId, "Codex threadId");
    const payload = await this.request(
      `${BRIDGE_PREFIX}/threads/${encodeURIComponent(normalizedThreadId)}`,
    );
    return requiredEnvelopeValue(payload, "result");
  }

  async dispatch(input: CodexDispatchRequest): Promise<CodexDispatchResult> {
    const payload = await this.request(`${BRIDGE_PREFIX}/dispatch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    return dispatchResult(requiredEnvelopeValue(payload, "data"));
  }

  async turnStatus(threadId: string, turnId?: string): Promise<CodexTurnStatusResult> {
    const normalizedThreadId = requiredText(threadId, "Codex threadId");
    const params = new URLSearchParams();
    if (turnId?.trim()) params.set("turnId", turnId.trim());
    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    const payload = await this.request(
      `${BRIDGE_PREFIX}/threads/${encodeURIComponent(normalizedThreadId)}/turn-status${suffix}`,
    );
    return turnStatusResult(requiredEnvelopeValue(payload, "data"));
  }

  async interrupt(threadId: string, turnId: string): Promise<CodexTurnStatusResult> {
    const normalizedThreadId = requiredText(threadId, "Codex threadId");
    const normalizedTurnId = requiredText(turnId, "Codex turnId");
    const payload = await this.request(
      `${BRIDGE_PREFIX}/threads/${encodeURIComponent(normalizedThreadId)}/turns/${encodeURIComponent(normalizedTurnId)}/interrupt`,
      { method: "POST" },
    );
    return turnStatusResult(requiredEnvelopeValue(payload, "data"));
  }

  async close(): Promise<void> {}

  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    timer.unref?.();

    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.baseUrl), {
        ...init,
        signal: controller.signal,
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === "AbortError"
        ? `timed out after ${this.timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new CodexMobileBridgeError(
        "CODEX_MOBILE_UNAVAILABLE",
        `Codex Mobile bridge unavailable at ${this.baseUrl.origin}: ${reason}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new CodexMobileBridgeError(
        "CODEX_MOBILE_UNAVAILABLE",
        `Codex Mobile bridge returned a non-JSON response (HTTP ${response.status}).`,
      );
    }

    const record = asRecord(payload);
    if (!response.ok) {
      const code = errorCode(record?.code) ?? (response.status >= 500
        ? "APP_SERVER_UNAVAILABLE"
        : "INVALID_ARGUMENT");
      const message = stringValue(record?.message ?? record?.error) ?? response.statusText ?? "request failed";
      throw new CodexMobileBridgeError(code, message);
    }
    if (record?.bridgeVersion !== 2) {
      throw new CodexMobileBridgeError(
        "CODEX_MOBILE_UNAVAILABLE",
        "Codex Mobile bridge version is incompatible; expected version 2.",
      );
    }
    return payload;
  }
}

export function normalizeCodexMobileUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CodexMobileBridgeError("INVALID_ARGUMENT", `Invalid DEVSPACE_CODEX_MOBILE_URL: ${value}`);
  }

  const hostname = url.hostname.toLowerCase();
  if (
    (url.protocol !== "http:" && url.protocol !== "https:")
    || !["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname)
    || url.username
    || url.password
  ) {
    throw new CodexMobileBridgeError(
      "INVALID_ARGUMENT",
      "DEVSPACE_CODEX_MOBILE_URL must be an HTTP(S) loopback URL without embedded credentials.",
    );
  }

  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
}

function requiredEnvelopeValue(payload: unknown, key: "result" | "data"): unknown {
  const record = asRecord(payload);
  if (!record || !(key in record)) {
    throw new CodexMobileBridgeError(
      "CODEX_MOBILE_UNAVAILABLE",
      `Codex Mobile bridge response is missing ${key}.`,
    );
  }
  return record[key];
}

function dispatchResult(value: unknown): CodexDispatchResult {
  const record = asRecord(value);
  const threadId = stringValue(record?.threadId);
  const state = turnState(record?.state);
  if (!threadId || !state) {
    throw new CodexMobileBridgeError("CODEX_MOBILE_UNAVAILABLE", "Codex Mobile returned an invalid dispatch response.");
  }
  return {
    threadId,
    ...(stringValue(record?.turnId) ? { turnId: stringValue(record?.turnId) } : {}),
    ...(stringValue(record?.cwd) ? { cwd: stringValue(record?.cwd) } : {}),
    state,
  };
}

function turnStatusResult(value: unknown): CodexTurnStatusResult {
  const base = dispatchResult(value);
  const record = asRecord(value);
  const queuedCount = typeof record?.queuedCount === "number" && Number.isInteger(record.queuedCount)
    ? record.queuedCount
    : undefined;
  return {
    ...base,
    ...(stringValue(record?.error) ? { error: stringValue(record?.error) } : {}),
    ...(queuedCount === undefined ? {} : { queuedCount }),
  };
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new CodexMobileBridgeError("INVALID_ARGUMENT", `${label} is required.`);
  return normalized;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function turnState(value: unknown): CodexTurnState | undefined {
  return [
    "queued",
    "running",
    "completed",
    "failed",
    "interrupted",
    "waiting_approval",
    "interrupt_requested",
    "unknown",
  ].includes(String(value)) ? value as CodexTurnState : undefined;
}

function errorCode(value: unknown): CodexBridgeErrorCode | undefined {
  return [
    "THREAD_NOT_FOUND",
    "WORKSPACE_NOT_FOUND",
    "THREAD_BUSY",
    "NO_ACTIVE_TURN",
    "TURN_NOT_FOUND",
    "TURN_NOT_ACTIVE",
    "INVALID_TARGET",
    "INVALID_MODE",
    "INVALID_ARGUMENT",
    "STEER_NOT_SUPPORTED",
    "INTERRUPT_NOT_SUPPORTED",
    "CODEX_MOBILE_UNAVAILABLE",
    "APP_SERVER_UNAVAILABLE",
  ].includes(String(value)) ? value as CodexBridgeErrorCode : undefined;
}
