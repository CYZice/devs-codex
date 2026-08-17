const DEFAULT_CODEX_MOBILE_URL = "http://127.0.0.1:5900";
const DEFAULT_TIMEOUT_MS = 30_000;
const BRIDGE_PREFIX = "/codex-api/integrations/devcodex/v1";

export interface CodexMobileDelivery {
  threadId: string;
  cwd?: string;
  delivery: "started" | "queued";
}

export interface CodexMobileBridgeApi {
  listThreads(limit?: number): Promise<unknown>;
  readThread(threadId: string): Promise<unknown>;
  sendMessage(threadId: string, message: string): Promise<CodexMobileDelivery>;
  close(): Promise<void>;
}

export class CodexMobileBridgeError extends Error {
  constructor(message: string) {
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

  async listThreads(limit = 20): Promise<unknown> {
    const payload = await this.request(`${BRIDGE_PREFIX}/threads?limit=${encodeURIComponent(String(limit))}`);
    return requiredEnvelopeValue(payload, "result");
  }

  async readThread(threadId: string): Promise<unknown> {
    const normalizedThreadId = threadId.trim();
    if (!normalizedThreadId) throw new CodexMobileBridgeError("Codex threadId is required.");
    const payload = await this.request(
      `${BRIDGE_PREFIX}/threads/${encodeURIComponent(normalizedThreadId)}/context`,
    );
    return requiredEnvelopeValue(payload, "result");
  }

  async sendMessage(threadId: string, message: string): Promise<CodexMobileDelivery> {
    const normalizedThreadId = threadId.trim();
    const normalizedMessage = message.trim();
    if (!normalizedThreadId) throw new CodexMobileBridgeError("Codex threadId is required.");
    if (!normalizedMessage) throw new CodexMobileBridgeError("Codex message is required.");

    const payload = await this.request(
      `${BRIDGE_PREFIX}/threads/${encodeURIComponent(normalizedThreadId)}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: normalizedMessage }),
      },
    );
    const data = asRecord(requiredEnvelopeValue(payload, "data"));
    const responseThreadId = stringValue(data?.threadId);
    const delivery = data?.delivery;
    if (!responseThreadId || (delivery !== "started" && delivery !== "queued")) {
      throw new CodexMobileBridgeError("Codex Mobile returned an invalid message-delivery response.");
    }
    return {
      threadId: responseThreadId,
      ...(stringValue(data?.cwd) ? { cwd: stringValue(data?.cwd) } : {}),
      delivery,
    };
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
        `Codex Mobile bridge returned a non-JSON response (HTTP ${response.status}).`,
      );
    }

    if (!response.ok) {
      const errorMessage = stringValue(asRecord(payload)?.error) ?? response.statusText ?? "request failed";
      throw new CodexMobileBridgeError(
        `Codex Mobile bridge request failed (HTTP ${response.status}): ${errorMessage}`,
      );
    }
    if (asRecord(payload)?.bridgeVersion !== 1) {
      throw new CodexMobileBridgeError("Codex Mobile bridge version is incompatible; expected version 1.");
    }
    return payload;
  }
}

export function normalizeCodexMobileUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CodexMobileBridgeError(`Invalid DEVSPACE_CODEX_MOBILE_URL: ${value}`);
  }

  const hostname = url.hostname.toLowerCase();
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname) ||
    url.username ||
    url.password
  ) {
    throw new CodexMobileBridgeError(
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
    throw new CodexMobileBridgeError(`Codex Mobile bridge response is missing ${key}.`);
  }
  return record[key];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
