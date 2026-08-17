import assert from "node:assert/strict";
import test from "node:test";
import {
  CodexMobileBridgeClient,
  CodexMobileBridgeError,
  normalizeCodexMobileUrl,
  type CodexMobileBridgeApi,
} from "./codex-mobile-bridge.js";
import {
  CodexRecentContextService,
  extractRecentTurns,
  extractThreadSummaries,
  formatRecentContext,
  normalizeWorkspacePath,
  selectLatestThread,
} from "./codex-recent-context.js";

test("thread summaries are sorted and workspace matching is exact", () => {
  const listed = {
    data: [
      { id: "older", cwd: "C:\\repo\\one", preview: "old", updatedAt: 100 },
      { id: "newer", cwd: "C:/repo/two/", name: "New", updated_at: "2026-08-15T10:00:00Z" },
    ],
  };

  assert.deepEqual(extractThreadSummaries(listed).map((thread) => thread.threadId), ["newer", "older"]);
  assert.equal(selectLatestThread(listed)?.threadId, "newer");
  assert.equal(selectLatestThread(listed, "C:/repo/one")?.threadId, "older");
  assert.equal(selectLatestThread(listed, "C:/repo")?.threadId, undefined);
  assert.equal(normalizeWorkspacePath("C:\\repo\\one\\"), normalizeWorkspacePath("C:/repo/one"));
});

test("recent context keeps normal user and agent messages only", () => {
  const response = {
    thread: {
      id: "thread-1",
      turns: [
        {
          id: "turn-1",
          status: "completed",
          items: [
            { type: "reasoning", summary: ["hidden"] },
            { type: "userMessage", content: [{ type: "text", text: "Please inspect this." }] },
            { type: "agentMessage", text: "Done." },
          ],
        },
      ],
    },
  };

  assert.deepEqual(extractRecentTurns(response), [{
    turnId: "turn-1",
    status: "completed",
    user: "Please inspect this.",
    agent: "Done.",
  }]);
});

test("service reads context and delegates message delivery to Codex Mobile", async () => {
  const client = new FakeCodexMobileBridge({
    listed: { data: [{ id: "thread-1", cwd: "C:/repo", preview: "Recent", updatedAt: 10 }] },
    reads: {
      "thread-1": {
        thread: {
          id: "thread-1",
          cwd: "C:/repo",
          preview: "Recent",
          turns: [{
            id: "turn-1",
            status: "completed",
            items: [{ type: "agentMessage", text: "Ready." }],
          }],
        },
      },
    },
    delivery: { threadId: "thread-1", cwd: "C:/repo", delivery: "queued" },
  });
  const service = new CodexRecentContextService(client);

  assert.deepEqual(await service.listExactWorkspaceRoots(), ["C:/repo"]);
  const context = await service.read({ cwd: "C:/repo", maxTurns: 2 });
  assert.equal(context.thread?.threadId, "thread-1");
  assert.equal(context.turns[0]?.agent, "Ready.");
  assert.match(formatRecentContext(context), /Thread ID: thread-1/);

  assert.deepEqual(await service.sendMessage("thread-1", "Continue."), {
    cwd: "C:/repo",
    thread: { threadId: "thread-1", cwd: "C:/repo" },
    delivery: "queued",
  });
  assert.deepEqual(client.calls.at(-1), {
    method: "sendMessage",
    threadId: "thread-1",
    message: "Continue.",
  });
});

test("Codex Mobile URL accepts loopback only", () => {
  assert.equal(normalizeCodexMobileUrl("http://127.0.0.1:5900/path").toString(), "http://127.0.0.1:5900/");
  assert.equal(normalizeCodexMobileUrl("http://localhost:5900").origin, "http://localhost:5900");
  assert.throws(
    () => normalizeCodexMobileUrl("http://192.168.1.20:5900"),
    (error: unknown) => error instanceof CodexMobileBridgeError && /loopback/.test(error.message),
  );
});

test("Codex Mobile client uses the versioned bridge endpoints", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
    if (url.includes("/messages")) {
      return jsonResponse({ bridgeVersion: 1, data: { threadId: "thread/a", cwd: "C:/repo", delivery: "started" } }, 202);
    }
    if (url.includes("/context")) {
      return jsonResponse({ bridgeVersion: 1, result: { thread: { id: "thread/a", turns: [] } } });
    }
    return jsonResponse({ bridgeVersion: 1, result: { data: [{ id: "thread/a" }] } });
  };
  const client = new CodexMobileBridgeClient("http://127.0.0.1:5900", 1000, fetchImpl);

  await client.listThreads(5);
  await client.readThread("thread/a");
  assert.deepEqual(await client.sendMessage("thread/a", "Ship it."), {
    threadId: "thread/a",
    cwd: "C:/repo",
    delivery: "started",
  });

  assert.match(calls[0]?.url ?? "", /\/devcodex\/v1\/threads\?limit=5$/);
  assert.match(calls[1]?.url ?? "", /\/threads\/thread%2Fa\/context$/);
  assert.match(calls[2]?.url ?? "", /\/threads\/thread%2Fa\/messages$/);
  assert.equal(calls[2]?.method, "POST");
  assert.equal(calls[2]?.body, JSON.stringify({ message: "Ship it." }));
});

class FakeCodexMobileBridge implements CodexMobileBridgeApi {
  readonly calls: unknown[] = [];

  constructor(private readonly values: {
    listed?: unknown;
    reads?: Record<string, unknown>;
    delivery?: { threadId: string; cwd?: string; delivery: "started" | "queued" };
  }) {}

  async listThreads(limit = 20): Promise<unknown> {
    this.calls.push({ method: "listThreads", limit });
    return this.values.listed ?? { data: [] };
  }

  async readThread(threadId: string): Promise<unknown> {
    this.calls.push({ method: "readThread", threadId });
    return this.values.reads?.[threadId] ?? { thread: { id: threadId, turns: [] } };
  }

  async sendMessage(threadId: string, message: string) {
    this.calls.push({ method: "sendMessage", threadId, message });
    return this.values.delivery ?? { threadId, delivery: "started" as const };
  }

  async close(): Promise<void> {}
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}
