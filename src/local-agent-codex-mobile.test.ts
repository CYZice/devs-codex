import assert from "node:assert/strict";
import test from "node:test";
import { CodexMobileAgentDriver } from "./local-agent-codex-mobile.js";
import { createLocalAgentAdapter } from "./local-agent-adapters.js";
import { CodexLocalAgentDriver } from "./local-agent-codex.js";
import type { LocalAgentRunInput } from "./local-agent-runtime.js";

const context = { agentId: "worker-1", provider: "codex" as const, workspaceRoot: "C:/repo" };
const input: LocalAgentRunInput = { prompt: "Inspect files", workspaceRoot: "C:/repo", writeMode: "read_only", model: "test-model", thinking: "high" };
function fixture(state = "completed") {
  const calls: { path: string; body?: any }[] = [];
  let persisted = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body });
    let payload: unknown;
    if (path === "/codex-api/rpc") {
      if (body.method === "turn/start") {
        assert.ok(persisted, "continuation identity must be persisted before starting work");
        payload = { result: { turn: { id: "turn-worker" } } };
      } else payload = { result: { thread: { id: "thread-worker" } } };
    } else if (path.endsWith("turn-status")) {
      assert.equal(new URL(String(url)).searchParams.get("turnId"), "turn-worker");
      payload = { bridgeVersion: 2, data: { threadId: "thread-worker", turnId: "turn-worker", state } };
    } else if (path.endsWith("interrupt")) {
      payload = { bridgeVersion: 2, data: { threadId: "thread-worker", turnId: "turn-worker", state: "interrupt_requested" } };
    } else {
      payload = { bridgeVersion: 2, result: { thread: { id: "thread-worker", turns: [
        { id: "unrelated-turn", items: [{ type: "agentMessage", text: "Wrong answer" }] },
        { id: "turn-worker", items: [{ type: "agentMessage", text: "Inspection complete" }] },
      ] } } };
    }
    return Response.json(payload);
  };
  return { calls, fetchImpl, persist: () => { persisted = true; } };
}

test("Codex defaults to Mobile; standalone requires explicit selection", () => {
  assert.ok(createLocalAgentAdapter("codex", { env: {} }) instanceof CodexMobileAgentDriver);
  assert.ok(createLocalAgentAdapter("codex", { env: { DEVSPACE_STANDALONE_CODEX_PROVIDER: "1" } }) instanceof CodexLocalAgentDriver);
});

test("Mobile provider preserves permission/model settings and exact task result", async () => {
  const f = fixture();
  const driver = new CodexMobileAgentDriver({}, f.fetchImpl, 1);
  const created = await driver.createRuntime(context);
  const runtime = created.value;
  const result = await runtime.run(input, { onSessionId: f.persist });
  assert.ok(result.isOk());
  assert.equal(result.value.finalResponse, "Inspection complete");
  assert.equal(result.value.providerSessionId, "thread-worker");
  const rpc = f.calls.filter((call) => call.body);
  assert.equal(rpc[0]!.body.method, "thread/start");
  assert.equal(rpc[0]!.body.params.sandbox, "read-only");
  assert.deepEqual(rpc[1]!.body.params.sandboxPolicy, { type: "readOnly" });
  assert.equal(rpc[1]!.body.params.model, "test-model");
  assert.equal(rpc[1]!.body.params.effort, "high");
  await runtime.releaseSession("thread-worker");
  await runtime.close();
  assert.equal(f.calls.length, 4, "idle cleanup must not send unsubscribe or shutdown to Mobile");
});

test("continuation resumes the persisted Mobile thread", async () => {
  const f = fixture();
  const runtime = (await new CodexMobileAgentDriver({}, f.fetchImpl, 1).createRuntime(context)).value;
  assert.ok((await runtime.run({ ...input, providerSessionId: "thread-worker", writeMode: "allowed" }, { onSessionId: f.persist })).isOk());
  assert.equal(f.calls[0]!.body.method, "thread/resume");
  assert.equal(f.calls[0]!.body.params.threadId, "thread-worker");
  assert.equal(f.calls[0]!.body.params.sandbox, "workspace-write");
  await runtime.close();
});

test("closing an active client interrupts only its exact turn", async () => {
  const f = fixture("running");
  const runtime = (await new CodexMobileAgentDriver({}, f.fetchImpl, 10).createRuntime(context)).value;
  const run = runtime.run(input, { onSessionId: f.persist });
  while (!f.calls.some((call) => call.path.endsWith("turn-status"))) await new Promise((resolve) => setTimeout(resolve, 1));
  await runtime.close();
  const result = await run;
  assert.ok(result.isErr());
  assert.equal(result.error.code, "PROVIDER_CANCELLED");
  assert.deepEqual(f.calls.filter((call) => call.path.endsWith("interrupt")).map((call) => call.path), [
    "/codex-api/integrations/devcodex/v2/threads/thread-worker/turns/turn-worker/interrupt",
  ]);
});

test("Mobile unavailable fails explicitly without a standalone fallback", async () => {
  let requests = 0;
  const runtime = (await new CodexMobileAgentDriver({}, async () => { requests++; throw new Error("connection refused"); }).createRuntime(context)).value;
  const result = await runtime.run(input);
  assert.ok(result.isErr());
  assert.equal(result.error.code, "PROVIDER_UNAVAILABLE");
  assert.equal(requests, 1);
  await runtime.close();
});

test("failed remote turns never return an unrelated assistant answer", async () => {
  const f = fixture("failed");
  const runtime = (await new CodexMobileAgentDriver({}, f.fetchImpl, 1).createRuntime(context)).value;
  const result = await runtime.run(input, { onSessionId: f.persist });
  assert.ok(result.isErr());
  assert.equal(result.error.code, "PROVIDER_EXECUTION_ERROR");
  assert.equal(f.calls.length, 3);
  await runtime.close();
});
