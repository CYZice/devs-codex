import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, type ServerConfig } from "./config.js";
import type { LocalAgentProviderAvailability } from "./local-agent-availability.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { ProcessSessionManager } from "./process-sessions.js";
import { createMcpServer } from "./server.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { WorkspaceRegistry } from "./workspaces.js";

const execFileAsync = promisify(execFile);

test("open_workspace keeps lifecycle flags out of model output and preserves complete card metadata", async (t) => {
  const providerNote = "app-server support is verified on first run";
  const context = await fixture(t, {
    localAgentProviders: [{ name: "codex", available: true, note: providerNote }],
  });
  const first = await callOpen(context.client, context.project, "chat-1");
  const repeated = await callOpen(context.client, context.project, "chat-1");

  const tools = await context.client.listTools();
  const openTool = tools.tools.find((tool) => tool.name === "open_workspace");
  const outputProperties = (openTool?.outputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  assert.equal(outputProperties && "workspaceReused" in outputProperties, false);
  assert.equal(outputProperties && "includeBootstrapContext" in outputProperties, false);
  const providerSchema = outputProperties?.agentProviders as {
    items?: { properties?: Record<string, unknown> };
  } | undefined;
  assert.ok(providerSchema?.items?.properties?.note);

  const firstStructured = structuredContent(first);
  assert.equal(firstStructured.workspaceId, structuredContent(repeated).workspaceId);
  assert.ok(Array.isArray(firstStructured.agentsFiles));
  assert.ok(Array.isArray(firstStructured.availableAgentsFiles));
  assert.ok(Array.isArray(firstStructured.skills));
  assert.ok(Array.isArray(firstStructured.agentProviders));
  assert.equal(
    (firstStructured.agentProviders as Array<Record<string, unknown>>)[0]?.note,
    providerNote,
  );
  assert.ok(Array.isArray(firstStructured.agents));
  assert.ok(Array.isArray(firstStructured.skillDiagnostics));
  assert.equal("workspaceReused" in firstStructured, false);
  assert.equal("includeBootstrapContext" in firstStructured, false);

  const repeatedStructured = structuredContent(repeated);
  assert.equal(repeatedStructured.agentsFiles, undefined);
  assert.equal(repeatedStructured.availableAgentsFiles, undefined);
  assert.equal(repeatedStructured.skills, undefined);
  assert.equal(repeatedStructured.agentProviders, undefined);
  assert.equal(repeatedStructured.agents, undefined);
  assert.equal(repeatedStructured.skillDiagnostics, undefined);
  assert.equal("workspaceReused" in repeatedStructured, false);
  assert.equal("includeBootstrapContext" in repeatedStructured, false);

  const card = responseCard(repeated);
  assert.equal(card.workspaceReused, true);
  assert.equal(card.includeBootstrapContext, false);
  assert.ok(Array.isArray(card.agentsFiles));
  assert.ok(Array.isArray(card.availableAgentsFiles));
  assert.ok(Array.isArray(card.skills));
  assert.ok(Array.isArray(card.agentProviders));
  assert.equal(
    (card.agentProviders as Array<Record<string, unknown>>)[0]?.note,
    providerNote,
  );
  assert.ok(Array.isArray(card.agents));
});

test("readonly mode exposes inspection without mutation or shell tools", async (t) => {
  const context = await fixture(t, { toolMode: "readonly" });
  const tools = await context.client.listTools();
  const names = new Set(tools.tools.map((tool) => tool.name));

  assert.equal(
    context.client.getServerVersion()?.description,
    "Local workspace operations and Codex conversation access through Orbis.",
  );
  assert.equal(
    context.client.getInstructions(),
    [
      "Use DevSpace for the user's local development projects.",
      "Use codex_list_threads to find Codex conversations through Orbis; pass query when the user gives a conversation title or title fragment. Use codex_read_thread to read the selected thread and codex_turn_status to check a turn's state. These tools do not require an open workspace. Open a workspace separately only to inspect project files or Git state.",
      "Use open_workspace when project files or Git state need inspection, then reuse its workspaceId for continued local work.",
      "Follow instructions and relevant skills returned by open_workspace.",
      "Use read, grep, glob, and ls for read-only workspace inspection.",
      "Use file_info for local file metadata, get_file to expose binary or complex local documents as MCP resources, and get_image when the model needs local image pixels.",
      'If the user refers to "my Obsidian", Obsidian notes, or an Obsidian Vault, use the default Vault workspace at D:\\Obsidian\\ABCDE. Call open_workspace with that path once, then reuse the returned workspaceId. Only ask for a Vault path if opening that workspace is rejected or unavailable. Use workspace file tools such as grep, read, glob, and ls for ordinary Markdown inspection; use the obsidian-cli skill for Vault-semantic operations.',
    ].join("\n\n"),
  );

  for (const name of [
    "open_workspace",
    "read",
    "file_info",
    "get_file",
    "get_image",
    "grep",
    "glob",
    "ls",
    "codex_list_threads",
    "codex_read_thread",
    "codex_turn_status",
  ]) {
    assert.equal(names.has(name), true, `${name} should be exposed in readonly mode`);
  }
  for (const name of ["write", "edit", "put_file", "apply_patch", "bash", "exec_command", "write_stdin", "codex_dispatch", "codex_interrupt"]) {
    assert.equal(names.has(name), false, `${name} must not be exposed in readonly mode`);
  }
});

test("Codex read tools report a missing, non-local, or stale Orbis endpoint without opening a workspace", async (t) => {
  const { client, config } = await fixture(t, { toolMode: "readonly" });
  const tools = await client.listTools();
  for (const name of ["codex_list_threads", "codex_read_thread"]) {
    assert.equal(tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint, true);
  }

  const missing = await client.callTool({ name: "codex_list_threads", arguments: {} });
  assert.equal(missing.isError, true);
  assert.match(responseText(missing), /^CODEX_DESKTOP_UNAVAILABLE: No Orbis bridge/);

  const endpoint = {
    schema: 1,
    url: "ws://192.0.2.1:12345",
    bridgePid: process.pid,
    codexPid: process.pid,
    startedAt: new Date().toISOString(),
  };
  await writeFile(config.orbisCodexEndpointFile, JSON.stringify(endpoint));
  const remote = await client.callTool({ name: "codex_read_thread", arguments: { threadId: "thread-1" } });
  assert.equal(remote.isError, true);
  assert.match(responseText(remote), /^CODEX_DESKTOP_UNAVAILABLE: .*not a supported local loopback endpoint/);

  await writeFile(config.orbisCodexEndpointFile, JSON.stringify({
    ...endpoint,
    url: "ws://127.0.0.1:12345",
    startedAt: "1970-01-01T00:00:00.000Z",
  }));
  const stale = await client.callTool({ name: "codex_list_threads", arguments: {} });
  assert.equal(stale.isError, true);
  assert.match(responseText(stale), /no longer live/);
});

test("Codex tools browse by update time, search by title, and read recent user and agent text", async (t) => {
  const { client, config, project } = await fixture(t, { toolMode: "readonly" });
  const active = { id: "active", name: "波长扫描", cwd: project, updatedAt: 1_700_000_000, status: { type: "active" } };
  const stored = { id: "history", cwd: project, status: { type: "notLoaded" } };
  const calls = await mockCodexDesktop(t, config, (method, params) => {
    switch (method) {
      case "initialize": return {};
      case "thread/list":
        if (params.searchTerm !== undefined) {
          assert.deepEqual(params, {
            limit: 1, sortKey: "updated_at", sortDirection: "desc", searchTerm: "波长扫描", useStateDbOnly: true, modelProviders: [],
          });
          return { data: [active], nextCursor: "more-matches" };
        }
        assert.deepEqual(params, {
          limit: 20, sortKey: "updated_at", sortDirection: "desc", cwd: project, modelProviders: [],
        });
        return { data: [active, stored] };
      case "thread/loaded/list":
        return params.cursor ? { data: [active.id] } : { data: ["another"], nextCursor: "next" };
      case "thread/read":
        assert.deepEqual(params, { threadId: active.id, includeTurns: false });
        return { thread: active };
      case "thread/turns/list":
        assert.deepEqual(params, { threadId: active.id, limit: 2, sortDirection: "desc", itemsView: "full" });
        return { data: [
          { id: "new", status: "inProgress", itemsView: "full", items: [
            { type: "reasoning", summary: ["private reasoning"] },
            { type: "agentMessage", text: "A reply" },
            { type: "commandExecution", aggregatedOutput: "private output" },
          ] },
          { id: "old", status: "completed", itemsView: "full", items: [
            { type: "userMessage", content: [{ type: "text", text: "A question" }, { type: "localImage", path: "private.png" }] },
          ] },
        ] };
      default: throw new Error(`Unexpected Codex RPC ${method}`);
    }
  });

  const list = await client.callTool({ name: "codex_list_threads", arguments: { cwd: project } });
  assert.notEqual(list.isError, true, responseText(list));
  assert.deepEqual(JSON.parse(JSON.stringify(structuredContent(list).threads)), [
    { threadId: active.id, cwd: project, name: active.name, status: "active", updatedAt: 1_700_000_000_000, loadedInDesktop: true },
    { threadId: stored.id, cwd: project, status: "notLoaded", loadedInDesktop: false },
  ]);
  assert.equal(structuredContent(list).hasMore, false);
  const search = await client.callTool({ name: "codex_list_threads", arguments: { query: " 波长扫描 ", limit: 1 } });
  assert.notEqual(search.isError, true, responseText(search));
  assert.equal((structuredContent(search).threads as { threadId: string }[])[0]?.threadId, active.id);
  assert.equal(structuredContent(search).hasMore, true);
  assert.match(responseText(search), /More threads match/);
  const read = await client.callTool({ name: "codex_read_thread", arguments: { threadId: active.id } });
  assert.notEqual(read.isError, true, responseText(read));
  assert.deepEqual(JSON.parse(JSON.stringify(structuredContent(read).turns)), [
    { turnId: "old", status: "completed", userMessage: "A question" },
    { turnId: "new", status: "inProgress", agentMessage: "A reply" },
  ]);
  assert.doesNotMatch(responseText(read), /private/);
  assert.deepEqual(calls, [
    "initialize", "initialized", "thread/list", "thread/loaded/list", "thread/loaded/list",
    "initialize", "initialized", "thread/list", "thread/loaded/list", "thread/loaded/list",
    "initialize", "initialized", "thread/read", "thread/turns/list",
  ]);
});

test("Codex control tools use exact native turns and approved directories", async (t) => {
  const { client, config, project } = await fixture(t, { toolMode: "codex" });
  const current = { id: "current", status: "inProgress" };
  const previous = { id: "previous", status: "completed" };
  const active = { id: "active", cwd: project, status: { type: "active", activeFlags: ["waitingOnApproval"] } };
  let disconnectOnStart = false;
  const calls = await mockCodexDesktop(t, config, (method, params) => {
    switch (method) {
      case "initialize": return {};
      case "thread/read":
        if (params.threadId === "saved") return { thread: { id: "saved", cwd: project, status: { type: "notLoaded" } } };
        assert.equal(params.threadId, active.id);
        return { thread: active };
      case "thread/turns/list":
        assert.equal(params.itemsView, "notLoaded");
        return params.cursor ? { data: [previous] } : { data: [current], nextCursor: "older" };
      case "thread/resume":
        assert.deepEqual(params, { threadId: "saved", excludeTurns: true });
        return { thread: { id: "saved", cwd: project, status: { type: "idle" } } };
      case "thread/start":
        assert.deepEqual(params, { cwd: project });
        return { thread: { id: "new", cwd: project, status: { type: "idle" } } };
      case "turn/start":
        assert.ok(params.threadId === "new" || params.threadId === "saved");
        assert.deepEqual(params.input, [{ type: "text", text: "  Confirmed prompt\n" }]);
        if (disconnectOnStart) return undefined;
        return { turn: { id: "accepted", status: "inProgress" } };
      case "turn/steer":
        assert.deepEqual(params, { threadId: "active", expectedTurnId: "current", input: [{ type: "text", text: "Follow-up" }] });
        return { turnId: current.id };
      case "turn/interrupt":
        assert.deepEqual(params, { threadId: "active", turnId: "current" });
        return {};
      default: throw new Error(`Unexpected Codex RPC ${method}`);
    }
  });
  const available = (await client.listTools()).tools;
  for (const name of ["codex_dispatch", "codex_interrupt"]) {
    assert.equal(available.find((tool) => tool.name === name)?.annotations?.readOnlyHint, false);
  }
  const status = await client.callTool({ name: "codex_turn_status", arguments: { threadId: "active" } });
  assert.equal(structuredContent(status).state, "waiting_approval");
  assert.equal(structuredContent(status).turnId, current.id);
  const history = await client.callTool({ name: "codex_turn_status", arguments: { threadId: "active", turnId: "previous" } });
  assert.equal(structuredContent(history).state, "completed");
  const stale = await client.callTool({ name: "codex_interrupt", arguments: { threadId: "active", turnId: "previous" } });
  assert.equal(stale.isError, true);
  assert.match(responseText(stale), /^TURN_NOT_ACTIVE/);
  assert.ok(!calls.includes("turn/interrupt"));
  const stopped = await client.callTool({ name: "codex_interrupt", arguments: { threadId: "active", turnId: "current" } });
  assert.equal(structuredContent(stopped).state, "interrupt_requested");

  const blocked = await client.callTool({
    name: "codex_dispatch", arguments: { message: "Confirmed prompt", target: { type: "new", cwd: tmpdir() } },
  });
  assert.equal(blocked.isError, true);
  assert.match(responseText(blocked), /^WORKSPACE_NOT_AUTHORIZED/);
  assert.ok(!calls.includes("thread/start"));
  for (const target of [{ type: "thread", threadId: "saved" }, { type: "new", cwd: project }]) {
    const result = await client.callTool({ name: "codex_dispatch", arguments: { message: "  Confirmed prompt\n", target } });
    assert.notEqual(result.isError, true, responseText(result));
    assert.equal(structuredContent(result).turnId, "accepted");
  }
  const followUp = await client.callTool({
    name: "codex_dispatch",
    arguments: { message: "Follow-up", target: { type: "turn", threadId: "active", turnId: "current" } },
  });
  assert.equal(structuredContent(followUp).turnId, "current");
  assert.equal(calls.filter((method) => method === "turn/start").length, 2);
  assert.equal(calls.filter((method) => method === "turn/interrupt").length, 1);
  disconnectOnStart = true;
  const uncertain = await client.callTool({
    name: "codex_dispatch",
    arguments: { message: "  Confirmed prompt\n", target: { type: "thread", threadId: "saved" } },
  });
  assert.equal(uncertain.isError, true);
  assert.match(responseText(uncertain), /^CODEX_DESKTOP_OUTCOME_UNKNOWN: .*Check .* before retrying/);
  assert.equal(calls.filter((method) => method === "turn/start").length, 3);
});

async function mockCodexDesktop(
  t: TestContext, config: ServerConfig, handle: (method: string, params: Record<string, unknown>) => unknown,
): Promise<string[]> {
  await writeFile(config.orbisCodexEndpointFile, JSON.stringify({
    schema: 1, url: "ws://127.0.0.1:12345", bridgePid: process.pid,
    codexPid: process.pid, startedAt: new Date().toISOString(),
  }));
  const calls: string[] = [];
  const NativeWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = NativeWebSocket; });
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }

    send(json: string) {
      const { id, method, params } = JSON.parse(json);
      calls.push(method);
      if (id === undefined) return;
      const result = handle(method, params);
      if (result === undefined) { this.close(); return; }
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ method: "thread/status/changed" }) }));
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }));
    }

    close() { this.dispatchEvent(new Event("close")); }
  } as unknown as typeof WebSocket;
  return calls;
}

test("mutable tools require an explicit local-operation request in their descriptions", async (t) => {
  const full = await fixture(t, { toolMode: "full" });
  const fullTools = new Map((await full.client.listTools()).tools.map((tool) => [tool.name, tool]));

  for (const name of ["write", "edit", "put_file", "bash"]) {
    assert.match(fullTools.get(name)?.description ?? "", /only after the user explicitly asks/i);
    if (name !== "put_file") {
      assert.match(fullTools.get(name)?.description ?? "", /do not infer/i);
    }
  }
  assert.deepEqual(fullTools.get("put_file")?._meta, { "openai/fileParams": ["file"] });
  assert.equal(fullTools.get("put_file")?.annotations?.destructiveHint, true);

  const codex = await fixture(t, { toolMode: "codex" });
  const codexTools = new Map((await codex.client.listTools()).tools.map((tool) => [tool.name, tool]));

  for (const name of ["grep", "glob", "ls"]) {
    const tool = codexTools.get(name);
    assert.ok(tool, `${name} should be exposed in codex mode`);
    assert.equal(tool.annotations?.readOnlyHint, true);
  }
  for (const name of ["put_file", "apply_patch", "exec_command", "write_stdin"]) {
    assert.match(codexTools.get(name)?.description ?? "", /user explicitly/i);
  }
  assert.match(codex.client.getInstructions() ?? "", /Prefer read, grep, glob, and ls for read-only workspace inspection/);
  assert.match(codex.client.getInstructions() ?? "", /Do not use exec_command merely to replace read-only workspace tools/);
});

test("workspace file bridge exposes binary resources and inline images without leaking host paths", async (t) => {
  const context = await fixture(t, { toolMode: "readonly" });
  const deckBytes = Buffer.from("PK\u0003\u0004fake-pptx-binary\u0000payload", "utf8");
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(join(context.project, "deck.pptx"), deckBytes);
  await writeFile(join(context.project, "pixel.png"), pngBytes);
  const opened = await callOpen(context.client, context.project, "chat-file-bridge");
  const workspaceId = structuredContent(opened).workspaceId as string;

  const info = await context.client.callTool({
    name: "file_info",
    arguments: { workspaceId, path: "deck.pptx" },
  });
  assert.deepEqual(structuredContent(info), {
    path: "deck.pptx",
    name: "deck.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    size: deckBytes.length,
    modifiedAt: structuredContent(info).modifiedAt,
    resourceUri: structuredContent(info).resourceUri,
  });

  const exposed = await context.client.callTool({
    name: "get_file",
    arguments: { workspaceId, path: "deck.pptx" },
  });
  const exposedContent = exposed.content as Array<Record<string, unknown>>;
  const resourceLink = exposedContent.find((item) => item.type === "resource_link");
  assert.ok(resourceLink);
  assert.equal(resourceLink.name, "deck.pptx");
  assert.equal(resourceLink.mimeType, "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  assert.equal(typeof resourceLink.uri, "string");
  assert.match(resourceLink.uri as string, /^devcodex:\/\/workspace-file\//u);
  assert.doesNotMatch(responseText(exposed), /devspace-server-test-/u);
  assert.match(responseText(exposed), /^Resource uri: devcodex:\/\/workspace-file\//u);

  const resource = await context.client.readResource({ uri: resourceLink.uri as string });
  const contents = resource.contents[0] as { blob?: string; mimeType?: string } | undefined;
  assert.equal(contents?.mimeType, "application/vnd.openxmlformats-officedocument.presentationml.presentation");
  assert.equal(Buffer.from(contents?.blob ?? "", "base64").equals(deckBytes), true);

  const autoReadDeck = await context.client.callTool({
    name: "read",
    arguments: { workspaceId, path: "deck.pptx" },
  });
  const autoReadDeckContent = autoReadDeck.content as Array<Record<string, unknown>>;
  const autoReadResource = autoReadDeckContent.find((item) => item.type === "resource_link");
  assert.ok(autoReadResource);
  assert.equal(autoReadResource.name, "deck.pptx");
  assert.equal(autoReadResource.mimeType, "application/vnd.openxmlformats-officedocument.presentationml.presentation");

  const autoReadImage = await context.client.callTool({
    name: "read",
    arguments: { workspaceId, path: "pixel.png" },
  });
  const autoReadImageContent = autoReadImage.content as Array<Record<string, unknown>>;
  const autoReadImageBlock = autoReadImageContent.find((item) => item.type === "image");
  assert.ok(autoReadImageBlock);
  assert.equal(autoReadImageBlock.mimeType, "image/png");
  assert.equal(Buffer.from(autoReadImageBlock.data as string, "base64").equals(pngBytes), true);

  const image = await context.client.callTool({
    name: "get_image",
    arguments: { workspaceId, path: "pixel.png" },
  });
  const imageContent = image.content as Array<Record<string, unknown>>;
  const imageBlock = imageContent.find((item) => item.type === "image");
  assert.ok(imageBlock);
  assert.equal(imageBlock.mimeType, "image/png");
  assert.equal(Buffer.from(imageBlock.data as string, "base64").equals(pngBytes), true);

  const traversal = await context.client.callTool({
    name: "get_file",
    arguments: { workspaceId, path: "../outside.pptx" },
  });
  assert.equal(traversal.isError, true);
});

test("concurrent checkout opens return one full context and one reuse instruction", async (t) => {
  const context = await fixture(t);
  const [first, second] = await Promise.all([
    callOpen(context.client, context.project, "chat-1"),
    callOpen(context.client, context.project, "chat-1"),
  ]);

  assert.equal(structuredContent(first).workspaceId, structuredContent(second).workspaceId);
  assert.equal(
    [first, second].filter((result) => Array.isArray(structuredContent(result).agentsFiles)).length,
    1,
  );
  assert.equal(
    [first, second].filter((result) => responseText(result).includes("Workspace already open as")).length,
    1,
  );
});

test("new worktrees always receive a fresh workspace and complete worktree context", async (t) => {
  const context = await fixture(t, { git: true });
  const checkout = await callOpen(context.client, context.project, "chat-1");
  const firstWorktree = await callOpen(context.client, context.project, "chat-1", "worktree");
  const secondWorktree = await callOpen(context.client, context.project, "chat-1", "worktree");
  const checkoutAgain = await callOpen(context.client, context.project, "chat-1");

  assert.notEqual(structuredContent(firstWorktree).workspaceId, structuredContent(secondWorktree).workspaceId);
  assert.equal(structuredContent(checkoutAgain).workspaceId, structuredContent(checkout).workspaceId);
  for (const result of [firstWorktree, secondWorktree]) {
    const structured = structuredContent(result);
    assert.equal(structured.mode, "worktree");
    assert.ok(Array.isArray(structured.agentsFiles));
    assert.ok(Array.isArray(structured.availableAgentsFiles));
    assert.ok(Array.isArray(structured.skills));
    assert.ok(Array.isArray(structured.agentProviders));
    assert.ok(Array.isArray(structured.agents));
    assert.ok(Array.isArray(structured.skillDiagnostics));
    assert.match(responseText(result), /Opened isolated worktree workspace/);
  }
  assert.equal(structuredContent(checkoutAgain).agentsFiles, undefined);
});

test("checkout opened after a worktree receives its own complete context", async (t) => {
  const context = await fixture(t, { git: true });
  const worktree = await callOpen(context.client, context.project, "chat-1", "worktree");
  const checkout = await callOpen(context.client, context.project, "chat-1");
  const checkoutAgain = await callOpen(context.client, context.project, "chat-1");

  assert.equal(structuredContent(worktree).mode, "worktree");
  assert.ok(Array.isArray(structuredContent(worktree).agentsFiles));
  assert.equal(structuredContent(checkout).mode, "checkout");
  assert.ok(Array.isArray(structuredContent(checkout).agentsFiles));
  assert.equal(structuredContent(checkoutAgain).workspaceId, structuredContent(checkout).workspaceId);
  assert.equal(structuredContent(checkoutAgain).agentsFiles, undefined);
});

test("a host without conversation metadata receives normal explicit-workspace behavior", async (t) => {
  const context = await fixture(t);
  const first = await callOpen(context.client, context.project);
  const second = await callOpen(context.client, context.project);

  assert.notEqual(structuredContent(first).workspaceId, structuredContent(second).workspaceId);
  assert.ok(Array.isArray(structuredContent(first).agentsFiles));
  assert.ok(Array.isArray(structuredContent(second).agentsFiles));
  assert.doesNotMatch(responseText(first), /conversation metadata/i);
  assert.doesNotMatch(responseText(second), /conversation metadata/i);
});

test("checkout reuse and context suppression survive a registry restart", async (t) => {
  const context = await fixture(t);
  const first = await callOpen(context.client, context.project, "chat-1");
  const firstWorkspaceId = structuredContent(first).workspaceId;

  await context.close();

  const restoredStore = new SqliteWorkspaceStore(context.stateDir);
  const restoredServer = createMcpServer(
    context.config,
    new WorkspaceRegistry(context.config, restoredStore),
    createReviewCheckpointManager(),
    new ProcessSessionManager(),
    [],
    [],
  );
  const [restoredClientTransport, restoredServerTransport] = InMemoryTransport.createLinkedPair();
  const restoredClient = new Client({ name: "devspace-restored-test-client", version: "1.0.0" });
  let restoredClosed = false;
  const closeRestored = async () => {
    if (restoredClosed) return;
    restoredClosed = true;
    await restoredClient.close();
    await restoredServer.close();
    restoredStore.close();
  };
  t.after(closeRestored);

  try {
    await Promise.all([
      restoredClient.connect(restoredClientTransport),
      restoredServer.connect(restoredServerTransport),
    ]);

    const restored = await callOpen(restoredClient, context.project, "chat-1");
    assert.equal(structuredContent(restored).workspaceId, firstWorkspaceId);
    assert.equal(structuredContent(restored).agentsFiles, undefined);
  } finally {
    await closeRestored();
  }
});

interface ServerFixture {
  client: Client;
  project: string;
  config: ServerConfig;
  stateDir: string;
  close: () => Promise<void>;
}

async function fixture(
  t: TestContext,
  options: {
    git?: boolean;
    toolMode?: "readonly" | "full" | "codex";
    localAgentProviders?: LocalAgentProviderAvailability[];
  } = {},
): Promise<ServerFixture> {
  const root = await mkdtemp(join(tmpdir(), "devspace-server-test-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const stateDir = join(root, ".state");

  await mkdir(join(project, ".devspace", "agents"), { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "AGENTS.md"), "global instructions\n");
  await writeFile(join(project, "AGENTS.md"), "project instructions\n");
  await writeFile(join(project, ".devspace", "agents", "reviewer.md"), [
    "---",
    "name: reviewer",
    "description: Reviews project changes.",
    "provider: codex",
    "---",
    "Review changes.",
  ].join("\n"));

  if (options.git) {
    await writeFile(join(project, "README.md"), "hello\n");
    await git(project, ["init"]);
    await git(project, ["config", "user.email", "devspace@example.com"]);
    await git(project, ["config", "user.name", "DevSpace Test"]);
    await git(project, ["add", "."]);
    await git(project, ["commit", "-m", "Initial commit"]);
  }

  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: join(root, ".config"),
    DEVSPACE_ALLOWED_ROOTS: root,
    DEVSPACE_WORKTREE_ROOT: join(root, ".worktrees"),
    DEVSPACE_AGENT_DIR: agentDir,
    DEVSPACE_WIDGETS: "full",
    DEVSPACE_TOOL_MODE: options.toolMode ?? "full",
    ORBIS_CODEX_DESKTOP_ENDPOINT: join(root, "codex-desktop-endpoint.json"),
    DEVSPACE_SUBAGENTS: options.localAgentProviders ? "1" : "0",
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    PORT: "1",
  });
  const store = new SqliteWorkspaceStore(stateDir);
  const workspaces = new WorkspaceRegistry(config, store);
  const server = createMcpServer(
    config,
    workspaces,
    createReviewCheckpointManager(),
    new ProcessSessionManager(),
    options.localAgentProviders ?? [],
    [],
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "devspace-test-client", version: "1.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await client.close();
    await server.close();
    store.close();
  };

  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });

  return { client, project, config, stateDir, close };
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function callOpen(
  client: Client,
  path: string,
  conversationScopeId?: string,
  mode?: "checkout" | "worktree",
): Promise<Awaited<ReturnType<Client["callTool"]>>> {
  const params = {
    name: "open_workspace",
    arguments: {
      path,
      ...(mode ? { mode } : {}),
    },
    ...(conversationScopeId
      ? { _meta: { "openai/session": conversationScopeId } }
      : {}),
  } as Parameters<Client["callTool"]>[0];
  return client.callTool(params);
}

function structuredContent(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  assert.ok(result.structuredContent);
  return result.structuredContent as Record<string, unknown>;
}

function responseText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content));
  const first = content[0] as { type?: unknown; text?: unknown } | undefined;
  assert.equal(first?.type, "text");
  assert.equal(typeof first?.text, "string");
  return first?.text as string;
}

function responseCard(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const metadata = result._meta;
  assert.ok(metadata && typeof metadata === "object");
  const card = (metadata as Record<string, unknown>).card;
  assert.ok(card && typeof card === "object");
  return card as Record<string, unknown>;
}
