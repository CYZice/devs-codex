import assert from "node:assert/strict";
import test from "node:test";
import {
  CodexMobileBridgeClient,
  CodexMobileBridgeError,
  normalizeCodexMobileUrl,
  type CodexDispatchRequest,
  type CodexDispatchResult,
  type CodexMobileBridgeApi,
  type CodexTurnStatusResult,
} from "./codex-mobile-bridge.js";
import {
  CodexThreadService,
  extractThreadSummaries,
  extractThreadTurns,
  formatThreadRead,
  normalizeWorkspacePath,
} from "./codex-thread-service.js";

test("thread summaries are sorted and workspace paths normalize exactly", () => {
  const listed = {
    data: [
      { id: "older", cwd: "C:\\repo\\one", preview: "old", updatedAt: 100 },
      { id: "newer", cwd: "C:/repo/two/", name: "New", updated_at: "2026-08-15T10:00:00Z" },
    ],
  };

  assert.deepEqual(extractThreadSummaries(listed).map((thread) => thread.threadId), ["newer", "older"]);
  assert.equal(normalizeWorkspacePath("C:\\repo\\one\\"), normalizeWorkspacePath("C:/repo/one"));
});

test("thread reads keep normal user and agent messages only", () => {
  const response = {
    thread: {
      id: "thread-1",
      turns: [{
        id: "turn-1",
        status: "completed",
        items: [
          { type: "reasoning", summary: ["hidden"] },
          { type: "userMessage", content: [{ type: "text", text: "Please inspect this." }] },
          { type: "agentMessage", text: "Done." },
        ],
      }],
    },
  };

  assert.deepEqual(extractThreadTurns(response), [{
    turnId: "turn-1",
    status: "completed",
    userMessage: "Please inspect this.",
    agentMessage: "Done.",
  }]);
});

test("service delegates thread, dispatch, status, and interrupt operations", async () => {
  const client = new FakeCodexMobileBridge();
  const service = new CodexThreadService(client);

  assert.deepEqual(await service.listExactWorkspaceRoots(), ["C:/repo"]);
  const read = await service.readThread("thread-1", 2);
  assert.equal(read.thread.threadId, "thread-1");
  assert.match(formatThreadRead(read), /Thread ID: thread-1/);

  const dispatch: CodexDispatchRequest = {
    message: "Continue.",
    target: { type: "thread", threadId: "thread-1" },
    mode: "queue",
  };
  assert.equal((await service.dispatch(dispatch)).state, "queued");
  assert.equal((await service.turnStatus("thread-1", "turn-1")).state, "running");
  assert.equal((await service.interrupt("thread-1", "turn-1")).state, "interrupt_requested");
  assert.deepEqual(client.calls.map((call) => call.method), [
    "listThreads",
    "readThread",
    "dispatch",
    "turnStatus",
    "interrupt",
  ]);
});

test("Codex Mobile URL accepts loopback only", () => {
  assert.equal(normalizeCodexMobileUrl("http://127.0.0.1:5900/path").toString(), "http://127.0.0.1:5900/");
  assert.equal(normalizeCodexMobileUrl("http://localhost:5900").origin, "http://localhost:5900");
  assert.throws(
    () => normalizeCodexMobileUrl("http://192.168.1.20:5900"),
    (error: unknown) => error instanceof CodexMobileBridgeError && error.code === "INVALID_ARGUMENT",
  );
});

test("Codex Mobile client uses only version 2 endpoints and preserves explicit modes", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
    if (url.endsWith("/dispatch")) {
      return jsonResponse({ bridgeVersion: 2, data: { threadId: "thread/a", turnId: "turn/1", cwd: "C:/repo", state: "running" } });
    }
    if (url.endsWith("/interrupt")) {
      return jsonResponse({ bridgeVersion: 2, data: { threadId: "thread/a", turnId: "turn/1", state: "interrupt_requested" } });
    }
    if (url.includes("/turn-status")) {
      return jsonResponse({ bridgeVersion: 2, data: { threadId: "thread/a", turnId: "turn/1", state: "waiting_approval", queuedCount: 1 } });
    }
    if (url.includes("/threads/thread%2Fa")) {
      return jsonResponse({ bridgeVersion: 2, result: { thread: { id: "thread/a", turns: [] } } });
    }
    return jsonResponse({ bridgeVersion: 2, result: { data: [{ id: "thread/a", cwd: "C:/repo" }] } });
  };
  const client = new CodexMobileBridgeClient("http://127.0.0.1:5900", 1000, fetchImpl);

  await client.listThreads({ limit: 5, cwd: "C:/repo" });
  await client.readThread("thread/a");
  const dispatched = await client.dispatch({
    message: "Keep the investigation.",
    target: { type: "thread", threadId: "thread/a" },
    mode: "steer",
  });
  await client.turnStatus("thread/a", "turn/1");
  await client.interrupt("thread/a", "turn/1");

  assert.equal(dispatched.state, "running");
  assert.match(calls[0]?.url ?? "", /\/devcodex\/v2\/threads\?limit=5&cwd=C%3A%2Frepo$/);
  assert.match(calls[1]?.url ?? "", /\/devcodex\/v2\/threads\/thread%2Fa$/);
  assert.equal(calls[2]?.body, JSON.stringify({
    message: "Keep the investigation.",
    target: { type: "thread", threadId: "thread/a" },
    mode: "steer",
  }));
  assert.match(calls[3]?.url ?? "", /\/turn-status\?turnId=turn%2F1$/);
  assert.match(calls[4]?.url ?? "", /\/threads\/thread%2Fa\/turns\/turn%2F1\/interrupt$/);
  assert.equal(calls[4]?.method, "POST");
  assert.equal(calls.some((call) => /\/devcodex\/v1\//.test(call.url)), false);
});

test("Codex Mobile client preserves standard bridge error codes", async () => {
  const client = new CodexMobileBridgeClient("http://127.0.0.1:5900", 1000, async () =>
    jsonResponse({ bridgeVersion: 2, code: "NO_ACTIVE_TURN", message: "No active turn." }, 409));
  await assert.rejects(
    () => client.turnStatus("thread-1"),
    (error: unknown) => error instanceof CodexMobileBridgeError
      && error.code === "NO_ACTIVE_TURN"
      && error.message === "No active turn.",
  );
});

class FakeCodexMobileBridge implements CodexMobileBridgeApi {
  readonly calls: Array<{ method: string; [key: string]: unknown }> = [];

  async listThreads(input: { limit?: number; cwd?: string } = {}): Promise<unknown> {
    this.calls.push({ method: "listThreads", input });
    return { data: [{ id: "thread-1", cwd: "C:/repo", updatedAt: 10 }] };
  }

  async readThread(threadId: string): Promise<unknown> {
    this.calls.push({ method: "readThread", threadId });
    return { thread: { id: threadId, cwd: "C:/repo", turns: [{ id: "turn-1", status: "completed", items: [{ type: "agentMessage", text: "Ready." }] }] } };
  }

  async dispatch(input: CodexDispatchRequest): Promise<CodexDispatchResult> {
    this.calls.push({ method: "dispatch", input });
    return { threadId: "thread-1", state: "queued" };
  }

  async turnStatus(threadId: string, turnId?: string): Promise<CodexTurnStatusResult> {
    this.calls.push({ method: "turnStatus", threadId, turnId });
    return { threadId, turnId, state: "running" };
  }

  async interrupt(threadId: string, turnId: string): Promise<CodexTurnStatusResult> {
    this.calls.push({ method: "interrupt", threadId, turnId });
    return { threadId, turnId, state: "interrupt_requested" };
  }

  async close(): Promise<void> {}
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}
