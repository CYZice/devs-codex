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
  const names = new Set(tools.tools.map((tool) => tool.name));
  for (const name of ["codex_list_threads", "codex_read_thread", "codex_dispatch", "codex_turn_status", "codex_interrupt"]) {
    assert.equal(names.has(name), true, `${name} should be exposed`);
  }
  for (const name of ["codex_list_recent_threads", "codex_recent_context", "codex_send_message"]) {
    assert.equal(names.has(name), false, `${name} must be removed`);
  }
  const openTool = tools.tools.find((tool) => tool.name === "open_workspace");
  const dispatchTool = tools.tools.find((tool) => tool.name === "codex_dispatch");
  const dispatchInputProperties = (dispatchTool?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  const dispatchOutputProperties = (dispatchTool?.outputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  assert.equal(Boolean(dispatchInputProperties && "target" in dispatchInputProperties), true);
  assert.equal(Boolean(dispatchInputProperties && "mode" in dispatchInputProperties), true);
  assert.equal(Boolean(dispatchOutputProperties && "turnId" in dispatchOutputProperties), true);
  assert.equal(Boolean(dispatchOutputProperties && "state" in dispatchOutputProperties), true);
  assert.equal(Boolean(dispatchOutputProperties && "delivery" in dispatchOutputProperties), false);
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

test("readonly mode exposes inspection and Codex bridge tools without mutation or shell tools", async (t) => {
  const context = await fixture(t, { toolMode: "readonly" });
  const tools = await context.client.listTools();
  const names = new Set(tools.tools.map((tool) => tool.name));

  assert.equal(
    context.client.getServerVersion()?.description,
    "Local project context and native Codex thread/turn control for ChatGPT. Discover and read threads, start or queue turns, steer active turns, inspect factual status, and interrupt exact turns through Codex Mobile.",
  );
  assert.equal(
    context.client.getInstructions(),
    [
      "Use DevCodex when the request concerns the user's local development projects or Codex Desktop/TUI sessions.",
      "Use codex_list_threads to discover native Codex threads, optionally filtered by exact cwd, then use codex_read_thread for recent meaningful turns. Thread discovery does not require open_workspace.",
      "Use open_workspace only when project files or Git state need inspection. Reuse its workspaceId for continued local work or when codex_dispatch creates a new thread for that workspace.",
      "Follow instructions and relevant skills returned by open_workspace.",
      "Use read, grep, glob, and ls for read-only workspace inspection.",
      "Use file_info for local file metadata, get_file to expose binary or complex local documents as MCP resources, and get_image when the model needs local image pixels.",
      'If the user refers to "my Obsidian", Obsidian notes, or an Obsidian Vault, use the default Vault workspace at D:\\Obsidian\\ABCDE. Call open_workspace with that path once, then reuse the returned workspaceId. Only ask for a Vault path if opening that workspace is rejected or unavailable. Use workspace file tools such as grep, read, glob, and ls for ordinary Markdown inspection; use the obsidian-cli skill for Vault-semantic operations.',
      "Only use codex_dispatch when the user explicitly asks or confirms the exact prompt and delivery mode. start requires an idle existing thread or creates a real new thread; queue uses Codex Mobile's queue; steer changes only the real active turn. Use codex_turn_status to inspect state and codex_interrupt only for an explicitly identified active turn. Never alter Codex sandbox, approval, or permission settings or auto-approve requests.",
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
    "codex_dispatch",
    "codex_turn_status",
    "codex_interrupt",
  ]) {
    assert.equal(names.has(name), true, `${name} should be exposed in readonly mode`);
  }
  for (const name of ["write", "edit", "put_file", "apply_patch", "bash", "exec_command", "write_stdin"]) {
    assert.equal(names.has(name), false, `${name} must not be exposed in readonly mode`);
  }
});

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
