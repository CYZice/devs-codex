import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import type { CodexObservedTurn } from "./codex-app-server.js";
import {
  CodexRecentContextService,
  extractLatestRawTurnStatus,
  extractRecentTurns,
  extractThreadSummaries,
  normalizeTurnStatus,
  normalizeWorkspacePath,
  selectLatestThread,
  threadIsWaitingForApproval,
  type CodexAppServerApi,
} from "./codex-recent-context.js";

test("extractThreadSummaries returns newest global thread summaries", () => {
  const cwd = join(process.cwd(), "project");
  assert.deepEqual(
    extractThreadSummaries({
      data: [
        { id: "older", cwd, name: "Old", preview: "old", updatedAt: 100 },
        { id: "newer", cwd, name: "New", preview: "new", updatedAt: 200 },
      ],
    }),
    [
      { threadId: "newer", cwd, name: "New", preview: "new", updatedAt: 200_000 },
      { threadId: "older", cwd, name: "Old", preview: "old", updatedAt: 100_000 },
    ],
  );
});

test("selectLatestThread chooses the newest thread with the exact workspace cwd", () => {
  const cwd = join(process.cwd(), "project");
  const selected = selectLatestThread(
    {
      data: [
        { id: "other", cwd: join(process.cwd(), "other"), updatedAt: 999 },
        { id: "older", cwd: cwd.replace(/\\/g, "/"), updatedAt: 100 },
        { id: "newer", cwd, updatedAt: 200 },
      ],
    },
    cwd,
  );

  assert.equal(selected?.threadId, "newer");
  assert.equal(selectLatestThread({ data: [{ id: "wrong", cwd: join(process.cwd(), "other") }] }, cwd), null);
});

test("extractRecentTurns keeps only userMessage and agentMessage items", () => {
  const turns = Array.from({ length: 6 }, (_, index) => ({
    id: `turn-${index}`,
    items: [
      { type: "reasoning", summary: ["ignore"] },
      { type: "commandExecution", command: "ignore" },
      { type: "userMessage", content: [{ type: "text", text: `user ${index}` }] },
      { type: "agentMessage", text: `codex ${index}` },
    ],
  }));

  assert.deepEqual(extractRecentTurns({ thread: { turns } }, 4), [
    { turnId: "turn-2", user: "user 2", agent: "codex 2" },
    { turnId: "turn-3", user: "user 3", agent: "codex 3" },
    { turnId: "turn-4", user: "user 4", agent: "codex 4" },
    { turnId: "turn-5", user: "user 5", agent: "codex 5" },
  ]);
});

test("normalizeWorkspacePath treats slash variants as the same path", () => {
  const cwd = join(process.cwd(), "project");
  assert.equal(normalizeWorkspacePath(cwd), normalizeWorkspacePath(cwd.replace(/\\/g, "/")));
});

test("recent context selection follows threadId, workspace cwd, then global latest", async () => {
  const project = join(process.cwd(), "project");
  const other = join(process.cwd(), "other");
  const client = new FakeCodexClient({
    listed: {
      data: [
        { id: "global", cwd: other, updatedAt: 300 },
        { id: "workspace", cwd: project, updatedAt: 200 },
      ],
    },
    reads: {
      direct: threadResponse("direct", project, "direct user"),
      workspace: threadResponse("workspace", project, "workspace user"),
      global: threadResponse("global", other, "global user"),
    },
  });
  const service = new CodexRecentContextService(client);

  assert.equal((await service.read({ threadId: "direct" })).thread?.threadId, "direct");
  assert.equal((await service.read({ cwd: project })).thread?.threadId, "workspace");
  assert.equal((await service.read()).thread?.threadId, "global");
  assert.deepEqual(client.calls.slice(0, 1), [{ method: "thread/read", threadId: "direct" }]);
});

test("sendMessage resumes and starts the original thread without cwd or permission overrides", async () => {
  const client = new FakeCodexClient({
    resumed: { thread: { id: "thread-1", cwd: "D:\\LiDAR FPGA", turns: [] } },
    started: { turn: { id: "turn-1", status: "inProgress", items: [] } },
  });
  const service = new CodexRecentContextService(client);

  const result = await service.sendMessage("thread-1", "Implement the agreed change.");

  assert.deepEqual(client.calls, [
    { method: "thread/resume", threadId: "thread-1" },
    {
      method: "turn/start",
      input: {
        threadId: "thread-1",
        items: [{ type: "text", text: "Implement the agreed change." }],
      },
    },
  ]);
  assert.deepEqual(result.turn, { turnId: "turn-1", status: "running" });
});

test("turn status distinguishes running, completed, waiting approval, and failed", () => {
  assert.deepEqual(normalizeTurnStatus({ turnId: "1", status: "inProgress" }), {
    turnId: "1",
    status: "running",
  });
  assert.deepEqual(normalizeTurnStatus({ turnId: "2", status: "completed" }), {
    turnId: "2",
    status: "completed",
  });
  assert.deepEqual(normalizeTurnStatus({ turnId: "3", status: "inProgress" }, true), {
    turnId: "3",
    status: "waiting_for_approval",
  });
  assert.deepEqual(normalizeTurnStatus({ turnId: "4", status: "failed", error: "boom" }), {
    turnId: "4",
    status: "failed",
    error: "boom",
  });
});

test("thread status detects approvals owned by another Codex client", () => {
  assert.equal(threadIsWaitingForApproval({
    thread: { status: { type: "active", activeFlags: ["waitingOnApproval"] } },
  }), true);
  assert.equal(threadIsWaitingForApproval({
    thread: { status: { type: "active", activeFlags: ["waitingOnUserInput"] } },
  }), false);
});

test("extractLatestRawTurnStatus returns the latest turn or a requested turn", () => {
  const value = {
    thread: {
      turns: [
        { id: "turn-1", status: "completed" },
        { id: "turn-2", status: "inProgress" },
      ],
    },
  };

  assert.deepEqual(extractLatestRawTurnStatus(value), { turnId: "turn-2", status: "inProgress" });
  assert.deepEqual(extractLatestRawTurnStatus(value, "turn-1"), { turnId: "turn-1", status: "completed" });
  assert.equal(extractLatestRawTurnStatus(value, "missing"), null);
});

class FakeCodexClient implements CodexAppServerApi {
  readonly calls: unknown[] = [];

  constructor(private readonly values: {
    listed?: unknown;
    reads?: Record<string, unknown>;
    resumed?: unknown;
    started?: unknown;
    observed?: CodexObservedTurn;
    waitingForApproval?: boolean;
  }) {}

  async listThreads(limit = 20): Promise<unknown> {
    this.calls.push({ method: "thread/list", limit });
    return this.values.listed ?? { data: [] };
  }

  async readThread(threadId: string): Promise<unknown> {
    this.calls.push({ method: "thread/read", threadId });
    return this.values.reads?.[threadId] ?? threadResponse(threadId, undefined, undefined);
  }

  async resumeThread(threadId: string): Promise<unknown> {
    this.calls.push({ method: "thread/resume", threadId });
    return this.values.resumed ?? threadResponse(threadId, undefined, undefined);
  }

  async startTurn(input: { threadId: string; items: Array<{ type: "text"; text: string }> }): Promise<unknown> {
    this.calls.push({ method: "turn/start", input });
    return this.values.started ?? { turn: { id: "turn", status: "inProgress", items: [] } };
  }

  getObservedTurn(): CodexObservedTurn | undefined {
    return this.values.observed;
  }

  isWaitingForApproval(): boolean {
    return this.values.waitingForApproval ?? false;
  }

  async close(): Promise<void> {}
}

function threadResponse(threadId: string, cwd?: string, userText?: string): unknown {
  return {
    thread: {
      id: threadId,
      cwd,
      updatedAt: 100,
      turns: userText
        ? [{
            id: `${threadId}-turn`,
            status: "completed",
            items: [{ type: "userMessage", content: [{ type: "text", text: userText }] }],
          }]
        : [],
    },
  };
}
