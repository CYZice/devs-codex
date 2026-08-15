import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { CodexAppServerClient, type CodexObservedTurn } from "./codex-app-server.js";
import {
  CodexRecentContextService,
  extractLatestRawTurnStatus,
  extractRecentTurns,
  extractThreadSummaries,
  mergeRecentTurns,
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

test("sendMessage refuses to start a second turn while the thread is active", async () => {
  const client = new FakeCodexClient({
    resumed: {
      thread: {
        id: "thread-1",
        status: { type: "active", activeFlags: ["waitingOnApproval"] },
        turns: [{ id: "turn-active", status: "inProgress", items: [] }],
      },
    },
  });
  const service = new CodexRecentContextService(client);

  await assert.rejects(
    service.sendMessage("thread-1", "Start another turn."),
    /already has an active turn \(turn-active\)/,
  );
  assert.deepEqual(client.calls, [{ method: "thread/resume", threadId: "thread-1" }]);
});

test("sendMessage trusts an idle resumed status over a stale observed turn", async () => {
  const client = new FakeCodexClient({
    resumed: {
      thread: {
        id: "thread-1",
        status: { type: "idle" },
        turns: [{ id: "turn-old", status: "completed", items: [] }],
      },
    },
    observedTurns: [{ id: "turn-stale", status: "inProgress" }],
  });
  const service = new CodexRecentContextService(client);

  const result = await service.sendMessage("thread-1", "Continue.");

  assert.equal(result.turn.status, "running");
  assert.equal(client.calls.some((call) => (call as { method?: string }).method === "turn/start"), true);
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

test("turn status does not assign a thread-level approval to a different turn", async () => {
  const client = new FakeCodexClient({
    reads: {
      "thread-1": {
        thread: {
          id: "thread-1",
          status: { type: "active", activeFlags: ["waitingOnApproval"] },
          turns: [
            { id: "turn-a", status: "inProgress", items: [] },
            { id: "turn-b", status: "inProgress", items: [] },
          ],
        },
      },
    },
    pendingApprovalTurns: ["turn-a"],
    hasPendingApproval: true,
  });
  const service = new CodexRecentContextService(client);

  const turnA = await service.readTurnStatus("thread-1", "turn-a");
  const turnB = await service.readTurnStatus("thread-1", "turn-b");

  assert.equal(turnA.turn?.status, "waiting_for_approval");
  assert.equal(turnB.turn?.status, "running");
  assert.equal(turnB.threadHasPendingApproval, true);
});

test("mergeRecentTurns includes live user and agent messages before they are persisted", () => {
  assert.deepEqual(
    mergeRecentTurns(
      [{ turnId: "turn-a", status: "completed", user: "old", agent: "done" }],
      [{ id: "turn-b", status: "inProgress", user: "new prompt", agent: "working" }],
      2,
    ),
    [
      { turnId: "turn-a", status: "completed", user: "old", agent: "done" },
      { turnId: "turn-b", status: "inProgress", user: "new prompt", agent: "working" },
    ],
  );
});

test("Codex app-server observations keep approvals and live messages scoped to a turn", () => {
  const client = new CodexAppServerClient("unused");
  const consume = (client as unknown as { consumeStdout(chunk: string): void }).consumeStdout.bind(client);

  consume(`${JSON.stringify({
    method: "turn/started",
    params: { threadId: "thread-1", turn: { id: "turn-b", status: "inProgress", items: [] } },
  })}\n`);
  consume(`${JSON.stringify({
    method: "item/started",
    params: {
      threadId: "thread-1",
      turnId: "turn-b",
      item: { id: "user-b", type: "userMessage", content: [{ type: "text", text: "check status" }] },
    },
  })}\n`);
  consume(`${JSON.stringify({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-b", itemId: "agent-b", delta: "Working " },
  })}\n`);
  consume(`${JSON.stringify({
    method: "item/agentMessage/delta",
    params: { threadId: "thread-1", turnId: "turn-b", itemId: "agent-b", delta: "now" },
  })}\n`);
  consume(`${JSON.stringify({
    id: 42,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-1", turnId: "turn-a", itemId: "command-a" },
  })}\n`);

  assert.deepEqual(client.getObservedTurn("thread-1", "turn-b"), {
    id: "turn-b",
    status: "inProgress",
    user: "check status",
    agent: "Working now",
  });
  assert.equal(client.isWaitingForApproval("thread-1", "turn-a"), true);
  assert.equal(client.isWaitingForApproval("thread-1", "turn-b"), false);
  assert.equal(client.hasPendingApproval("thread-1"), true);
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
    observedTurns?: CodexObservedTurn[];
    pendingApprovalTurns?: string[];
    hasPendingApproval?: boolean;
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

  getObservedTurns(): CodexObservedTurn[] {
    return this.values.observedTurns ?? (this.values.observed ? [this.values.observed] : []);
  }

  isWaitingForApproval(_threadId: string, turnId?: string): boolean {
    return Boolean(turnId && this.values.pendingApprovalTurns?.includes(turnId));
  }

  hasPendingApproval(): boolean {
    return this.values.hasPendingApproval ?? false;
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
