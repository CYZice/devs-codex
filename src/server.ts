import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { checkResourceAllowed, resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import express from "express";
import type { Request, Response } from "express";
import * as z from "zod/v4";
import { applyPatch } from "./apply-patch.js";
import {
  isArtifactDownloadSupportedPlatform,
  openAIFileReferenceInputSchema,
  registerArtifactTools,
} from "./artifact-tools.js";
import { loadConfig, type ServerConfig, type WidgetMode } from "./config.js";
import {
  createOpenAIIncomingArtifactAdapter,
  type IncomingArtifactAdapter,
} from "./incoming-artifacts.js";
import {
  logEvent,
  requestIp,
  requestPath,
  commandPreview,
  sessionIdPrefix,
} from "./logger.js";
import {
  CodexThreadService,
  formatThreadRead,
} from "./codex-thread-service.js";
import {
  CodexMobileBridgeClient,
  CodexMobileBridgeError,
  type CodexBridgeErrorCode,
} from "./codex-mobile-bridge.js";
import {
  editFileTool,
  findFilesTool,
  grepFilesTool,
  listDirectoryTool,
  readFileTool,
  runShellTool,
  writeFileTool,
} from "./pi-tools.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import {
  McpSessionRegistry,
  type McpSessionCloseResult,
} from "./mcp-sessions.js";
import { ProcessSessionManager, type ProcessSnapshot } from "./process-sessions.js";
import { createReviewCheckpointManager } from "./review-checkpoints.js";
import { openAiConversationScopeId } from "./request-meta.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { formatPathForPrompt } from "./skills.js";
import { createWorkspaceStore } from "./workspace-store.js";
import { formatAgentsPath, WorkspaceRegistry } from "./workspaces.js";
import { summarizeLocalAgentProfile } from "./local-agent-profiles.js";
import {
  formatLocalAgentProviderAvailabilitySummary,
  getLocalAgentProviderAvailabilitySnapshot,
  type LocalAgentProviderAvailability,
} from "./local-agent-availability.js";
import {
  describeLocalWorkspaceFile,
  isComplexBinaryMimeType,
  isInlineImageMimeType,
  LOCAL_FILE_RESOURCE_TEMPLATE,
  localFilePathFromResourceKey,
  mimeTypeForPath,
  readLocalWorkspaceFile,
} from "./local-file-bridge.js";
import { putWorkspaceFile } from "./local-file-writeback.js";

type Transport = StreamableHTTPServerTransport;
// MCP clients can reconnect without closing the previous transport. Bound stale
// session retention so abandoned MCP servers do not accumulate for the life of the process.
const MCP_SESSION_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const MCP_SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1_000;
const WORKSPACE_APP_URI = "ui://devspace/workspace-app.html";
const WORKSPACE_APP_MANIFEST_ENTRY = "workspace-app.html";
const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const FILE_WRITEBACK_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
const EDIT_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
const SHELL_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
const LOCAL_OPERATION_REQUIREMENT =
  "Only use local mutation or command execution after the user explicitly asks to operate on the local workspace. A request to inspect, analyze, review, explain, or propose changes is not permission to create, modify, move, or delete files, run tests or builds, start processes, or send input to a process. Do not infer permission from prior turns or from the fact that the task concerns code.";
const OBSIDIAN_WORKSPACE_INSTRUCTION =
  ' If the user refers to "my Obsidian", Obsidian notes, or an Obsidian Vault, use the default Vault workspace at D:\\Obsidian\\ABCDE. Call open_workspace with that path once, then reuse the returned workspaceId. Only ask for a Vault path if opening that workspace is rejected or unavailable. Use workspace file tools such as grep, read, glob, and ls for ordinary Markdown inspection; use the obsidian-cli skill for Vault-semantic operations.';
const CODEX_SEND_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
const CODEX_TURN_STATES = [
  "queued",
  "running",
  "completed",
  "failed",
  "interrupted",
  "waiting_approval",
  "interrupt_requested",
  "unknown",
] as const;

interface RunningServer {
  app: ReturnType<typeof createMcpExpressApp>;
  config: ServerConfig;
  localAgentProviders: LocalAgentProviderAvailability[];
  close(): Promise<void>;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      description?: string;
      mimeType?: string;
      size?: number;
      annotations?: {
        audience?: Array<"user" | "assistant">;
        priority?: number;
        lastModified?: string;
      };
    };

interface WorkspaceAppManifestEntry {
  file: string;
  css?: string[];
  isEntry?: boolean;
}

type WorkspaceAppManifest = Record<string, WorkspaceAppManifestEntry>;

interface DiffStats {
  additions: number;
  removals: number;
}

type ToolWidgetKind =
  | "workspace"
  | "read"
  | "write"
  | "edit"
  | "search"
  | "directory"
  | "shell"
  | "show_changes";

interface ToolDefinitionMeta extends Record<string, unknown> {
  ui: {
    resourceUri: string;
    visibility: ["model"];
  };
}

type EmptyToolDefinitionMeta = Record<string, unknown> & {
  "ui/resourceUri"?: string;
};

interface ToolWidgetDescriptorMeta {
  _meta: ToolDefinitionMeta | EmptyToolDefinitionMeta;
}

function shouldAttachWidget(mode: WidgetMode, kind: ToolWidgetKind): boolean {
  switch (mode) {
    case "off":
      return false;
    case "changes":
      return kind === "workspace" || kind === "show_changes";
    case "full":
      return true;
  }
}

function toolWidgetDescriptorMeta(
  config: ServerConfig,
  kind: ToolWidgetKind,
): ToolWidgetDescriptorMeta {
  if (!shouldAttachWidget(config.widgets, kind)) return { _meta: {} };

  return {
    _meta: {
      ui: {
        resourceUri: WORKSPACE_APP_URI,
        visibility: ["model"],
      },
    },
  };
}

const toolNames = {
  openWorkspace: "open_workspace",
  codexListThreads: "codex_list_threads",
  codexReadThread: "codex_read_thread",
  codexDispatch: "codex_dispatch",
  codexTurnStatus: "codex_turn_status",
  codexInterrupt: "codex_interrupt",
  read: "read",
  fileInfo: "file_info",
  getFile: "get_file",
  getImage: "get_image",
  putFile: "put_file",
  write: "write",
  edit: "edit",
  grep: "grep",
  glob: "glob",
  ls: "ls",
  shell: "bash",
} as const;

const workspaceIdDescription =
  "Workspace to use. Reuse the current project's workspaceId.";

interface ToolLogFields {
  tool: string;
  workspaceId?: string;
  path?: string;
  workingDirectory?: string;
  command?: string;
  commandLength?: number;
  success: boolean;
  durationMs: number;
  error?: string;
}

function serverInstructions(config: ServerConfig): string {
  const codexInstruction = ` Use ${toolNames.codexListThreads} to discover native Codex threads, then ${toolNames.codexReadThread} to inspect the selected thread before deciding whether its cwd also needs an open workspace. Only call ${toolNames.codexDispatch} after the user explicitly confirms the exact prompt and whether to start, queue, or steer it. Use ${toolNames.codexTurnStatus} for factual turn state and ${toolNames.codexInterrupt} only after the user explicitly asks to stop the exact active turn. Codex Mobile owns native threads, turns, queueing, approvals, permissions, and execution state; DevSpace never auto-approves or widens them.`;
  const artifactInstruction = config.artifactsEnabled && isArtifactDownloadSupportedPlatform()
    ? " When the user supplies or generates a file that is not present on the DevSpace host, use download_artifact with its native file value, the existing workspace ID, and a suitable relative destination path chosen from the user's request and project structure. The tool refuses to overwrite an existing destination and returns the normalized workspace-relative path. Use normal workspace tools when explicit inspection, replacement, movement, renaming, or deletion is needed. Do not recreate binary files with write/edit calls or place signed URLs, native file objects, base64 content, or invented host paths in shell commands or logs."
    : "";
  const showChangesInstruction =
    config.widgets === "changes" && config.toolMode !== "readonly"
      ? " If the turn successfully modifies files by creating, editing, overwriting, deleting, moving, or applying patches, call show_changes exactly once for that workspace after the final related file change and before your final response so the user can inspect the aggregate diff for that turn. Do not call it after every individual file change; do not skip it because individual file-change tools already returned diffs."
      : "";
  const localFileInstruction = ` For ordinary text and source files, keep using ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls}. Use ${toolNames.fileInfo} to inspect metadata before transferring large or binary files, ${toolNames.getFile} to expose PPT/PPTX, DOC/DOCX, PDF, XLS/XLSX, archives, and other local files to the host as MCP resources, and ${toolNames.getImage} when the model needs the actual pixels of a supported local image.`;
  const fileWritebackInstruction = config.toolMode === "readonly"
    ? ""
    : ` When the user explicitly asks to save a ChatGPT-attached or generated file into the local workspace, use ${toolNames.putFile} with the native file value and a workspace-relative destination. Existing files are preserved unless overwrite=true, which should only be used when replacement is explicitly requested.`;

  if (config.toolMode === "codex") {
      return `Use DevSpace for coding work. ${LOCAL_OPERATION_REQUIREMENT} Call ${toolNames.openWorkspace} once for each project folder or isolated worktree, then keep using its workspaceId. During continued work in the same project or worktree, do not call ${toolNames.openWorkspace} again. Open another workspace only when changing projects, switching checkout/worktree mode, creating another isolated worktree, or when the current workspaceId is rejected. Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for read-only workspace inspection.${localFileInstruction}${fileWritebackInstruction} Use apply_patch for all file modifications, exec_command for tests, builds, Git inspection, process operations, and commands that genuinely require shell execution, and write_stdin to poll or interact with running processes. Do not use exec_command merely to replace read-only workspace tools. Follow instructions returned by ${toolNames.openWorkspace}; read applicable instruction and skill files before working in their scope.${OBSIDIAN_WORKSPACE_INSTRUCTION}${codexInstruction}${artifactInstruction}${showChangesInstruction}`;
  }

  if (config.toolMode === "readonly") {
    return [
      "Use DevCodex when the request concerns the user's local development projects or Codex Desktop/TUI sessions.",
      "Use codex_list_threads to discover native Codex threads, optionally filtered by exact cwd, then use codex_read_thread for recent meaningful turns. Thread discovery does not require open_workspace.",
      "Use open_workspace only when project files or Git state need inspection. Reuse its workspaceId for continued local work or when codex_dispatch creates a new thread for that workspace.",
      "Follow instructions and relevant skills returned by open_workspace.",
      "Use read, grep, glob, and ls for read-only workspace inspection.",
      `Use ${toolNames.fileInfo} for local file metadata, ${toolNames.getFile} to expose binary or complex local documents as MCP resources, and ${toolNames.getImage} when the model needs local image pixels.`,
      OBSIDIAN_WORKSPACE_INSTRUCTION.trim(),
      "Only use codex_dispatch when the user explicitly asks or confirms the exact prompt and delivery mode. start requires an idle existing thread or creates a real new thread; queue uses Codex Mobile's queue; steer changes only the real active turn. Use codex_turn_status to inspect state and codex_interrupt only for an explicitly identified active turn. Never alter Codex sandbox, approval, or permission settings or auto-approve requests.",
    ].join("\n\n");
  }

  const inspection = config.toolMode !== "full"
    ? `In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use ${toolNames.shell} with command-line tools such as grep, rg, find, ls, and tree for search and directory inspection. `
    : `Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. `;

  const skills = config.skillsEnabled
    ? `When ${toolNames.openWorkspace} returns available skills and a task matches a skill, use ${toolNames.read} to read that skill's path before proceeding. Skill paths may be outside the workspace, but ${toolNames.read} only permits advertised SKILL.md files and files under already-loaded skill directories. `
    : "";

  const agentsMd = `Follow instructions returned by ${toolNames.openWorkspace}. Before working under a path listed in availableAgentsFiles, use ${toolNames.read} to inspect that instruction file and follow it. `;

  return `Use DevSpace for coding work. ${LOCAL_OPERATION_REQUIREMENT} Call ${toolNames.openWorkspace} once for each project folder or isolated worktree, then keep using its workspaceId. During continued work in the same project or worktree, do not call ${toolNames.openWorkspace} again. Open another workspace only when changing projects, switching checkout/worktree mode, creating another isolated worktree, or when the current workspaceId is rejected. ${agentsMd}${skills}${inspection}${localFileInstruction}${fileWritebackInstruction} Prefer ${toolNames.edit} for targeted modifications, ${toolNames.write} only for new files or complete rewrites, and ${toolNames.shell} for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not create or modify files with ${toolNames.shell}; avoid shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or any command whose purpose is to write project files.${OBSIDIAN_WORKSPACE_INSTRUCTION}${codexInstruction}${artifactInstruction}${showChangesInstruction}`;
}

function formatVisibleAgent(agent: {
  name: string;
  provider: string;
  model?: string;
  thinking?: string;
  providerAvailable?: boolean;
  providerUnavailableReason?: string;
}): string {
  const model = agent.model ? `, model ${agent.model}` : "";
  const thinking = agent.thinking ? `, thinking ${agent.thinking}` : "";
  const availability = agent.providerAvailable === false
    ? `, unavailable: ${agent.providerUnavailableReason ?? "provider unavailable"}`
    : "";
  return `${agent.name} (${agent.provider}${model}${thinking}${availability})`;
}

function formatUnavailableAgentProvider(provider: LocalAgentProviderAvailability): string {
  return `${provider.name} (${provider.reason ?? "unavailable"})`;
}

function formatAvailableAgentProvider(provider: LocalAgentProviderAvailability): string {
  return provider.note ? `${provider.name} (${provider.note})` : provider.name;
}

function resultOutputSchema(extra: z.ZodRawShape = {}): z.ZodRawShape {
  return {
    result: z
      .string()
      .describe(
        "Model-readable result text for follow-up reasoning and plain MCP hosts.",
      ),
    ...extra,
  };
}

const workspaceSkillOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  path: z.string(),
});

const workspaceAgentsFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
});

const workspaceLocalAgentOutputSchema = z.object({
  name: z.string(),
  description: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  providerAvailable: z.boolean().optional(),
  providerUnavailableReason: z.string().optional(),
});

const workspaceLocalAgentProviderOutputSchema = z.object({
  name: z.string(),
  available: z.boolean(),
  reason: z.string().optional(),
  note: z.string().optional(),
});

const workspaceAvailableAgentsFileOutputSchema = z.object({
  path: z.string(),
});

const reviewFileOutputSchema = z.object({
  path: z.string(),
  previousPath: z.string().optional(),
  type: z.enum(["change", "rename-pure", "rename-changed", "new", "deleted"]),
  additions: z.number(),
  removals: z.number(),
});

const reviewSummaryOutputSchema = z.object({
  files: z.number(),
  additions: z.number(),
  removals: z.number(),
});

function sendJsonRpcError(
  res: Response,
  status: number,
  code: number,
  message: string,
): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function requestLogFields(req: Request, config: ServerConfig): Record<string, unknown> {
  return {
    ip: requestIp(req, config.logging.trustProxy),
    host: req.header("host"),
    userAgent: req.header("user-agent"),
    origin: req.header("origin"),
    referer: req.header("referer"),
    contentLength: req.header("content-length"),
  };
}

function logToolCall(config: ServerConfig, fields: ToolLogFields): void {
  if (!config.logging.toolCalls) return;

  const { command, ...safeFields } = fields;
  logEvent(config.logging, fields.success ? "info" : "warn", "tool_call", {
    ...safeFields,
    commandPreview: config.logging.shellCommands && command ? commandPreview(command) : undefined,
  });
}

function contentText(content: ToolContent[]): string {
  return content
    .filter(
      (item): item is { type: "text"; text: string } => item.type === "text",
    )
    .map((item) => item.text)
    .join("\n");
}

function toolErrorPreview(content: ToolContent[]): string | undefined {
  const text = contentText(content).replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function logFailedToolResponse(
  config: ServerConfig,
  fields: Omit<ToolLogFields, "success" | "durationMs" | "error">,
  content: ToolContent[],
  startedAt: number,
): void {
  logToolCall(config, {
    ...fields,
    success: false,
    durationMs: Math.round(performance.now() - startedAt),
    error: toolErrorPreview(content),
  });
}

function textBlock(text: string): ToolContent {
  return { type: "text", text };
}

function codexToolFailure(
  config: ServerConfig,
  tool: string,
  startedAt: number,
  error: unknown,
  fields: { workspaceId?: string; path?: string } = {},
) {
  const code: CodexBridgeErrorCode = error instanceof CodexMobileBridgeError
    ? error.code
    : "APP_SERVER_UNAVAILABLE";
  const message = error instanceof Error ? error.message : String(error);
  const content = [textBlock(`${code}: ${message}`)];
  logFailedToolResponse(config, { tool, ...fields }, content, startedAt);
  return {
    isError: true,
    content,
    structuredContent: { code, message },
  };
}

function localFileToolFailure(
  config: ServerConfig,
  tool: string,
  startedAt: number,
  error: unknown,
  fields: { workspaceId?: string; path?: string } = {},
) {
  const message = error instanceof Error ? error.message : String(error);
  const content = [textBlock(message)];
  logFailedToolResponse(config, { tool, ...fields }, content, startedAt);
  return {
    isError: true,
    content,
    structuredContent: { message },
  };
}

function resourceTemplateVariable(value: string | string[] | undefined, name: string): string {
  if (typeof value === "string" && value.length > 0) return value;
  if (Array.isArray(value) && value.length === 1 && value[0]) return value[0];
  throw new Error(`Missing or invalid ${name} in workspace file resource URI.`);
}

async function resolveCodexTargetCwd(
  workspaces: WorkspaceRegistry,
  target: { workspaceId?: string; cwd?: string },
): Promise<string> {
  if (target.workspaceId) {
    try {
      return workspaces.getWorkspace(target.workspaceId).root;
    } catch {
      throw new CodexMobileBridgeError(
        "WORKSPACE_NOT_FOUND",
        `Unknown workspaceId: ${target.workspaceId}.`,
      );
    }
  }
  if (target.cwd) {
    try {
      return await workspaces.resolveAuthorizedPath(target.cwd);
    } catch {
      throw new CodexMobileBridgeError(
        "WORKSPACE_NOT_FOUND",
        `The requested cwd is not an authorized DevSpace workspace path: ${target.cwd}`,
      );
    }
  }
  throw new CodexMobileBridgeError(
    "INVALID_TARGET",
    "target=new requires exactly one of workspaceId or cwd.",
  );
}

function textSummary(content: ToolContent[]): {
  lines: number;
  characters: number;
} {
  const text = contentText(content);
  return {
    lines: text.length === 0 ? 0 : text.split("\n").length,
    characters: text.length,
  };
}

function contentLineCount(content: string): number {
  if (content.length === 0) return 0;
  return content.endsWith("\n")
    ? content.slice(0, -1).split("\n").length
    : content.split("\n").length;
}

function countDiffStats(diff: string | undefined): DiffStats {
  if (!diff) return { additions: 0, removals: 0 };

  let additions = 0;
  let removals = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    if (line.startsWith("-") && !line.startsWith("---")) removals++;
  }

  return { additions, removals };
}

function newFilePatch(path: string, content: string): string {
  const lines =
    content.length === 0
      ? []
      : content.endsWith("\n")
        ? content.slice(0, -1).split("\n")
        : content.split("\n");
  const hunkLength = lines.length;
  const hunkRange = hunkLength === 0 ? "+0,0" : `+1,${hunkLength}`;
  const body = lines.map((line) => `+${line}`).join("\n");

  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "index 0000000..0000000",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 ${hunkRange} @@`,
    body,
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

function assetBaseUrl(config: ServerConfig): string {
  return `${config.publicBaseUrl.replace(/\/+$/, "")}/mcp-app-assets`;
}

function uiManifestUrl(): URL {
  return new URL("../dist/ui/.vite/manifest.json", import.meta.url);
}

function readWorkspaceAppManifest(): WorkspaceAppManifest {
  return JSON.parse(readFileSync(uiManifestUrl(), "utf8")) as WorkspaceAppManifest;
}

function getWorkspaceAppManifestEntry(): WorkspaceAppManifestEntry {
  const manifest = readWorkspaceAppManifest();
  const entry = manifest[WORKSPACE_APP_MANIFEST_ENTRY];

  if (!entry?.file) {
    throw new Error(`Missing ${WORKSPACE_APP_MANIFEST_ENTRY} in UI manifest.`);
  }

  return entry;
}

function assetUrl(baseUrl: string, assetPath: string): string {
  return `${baseUrl}/${assetPath.replace(/^\/+/, "")}`;
}

function workspaceAppHtml(config: ServerConfig): string {
  const baseUrl = assetBaseUrl(config);
  const entry = getWorkspaceAppManifestEntry();
  const stylesheets = (entry.css ?? [])
    .map(
      (stylesheet) =>
        `    <link rel="stylesheet" crossorigin href="${assetUrl(baseUrl, stylesheet)}" />`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DevSpace Workspace</title>
    <script type="module" crossorigin src="${assetUrl(baseUrl, entry.file)}"></script>
${stylesheets}
  </head>
  <body>
    <main id="app" class="shell">
      <section class="empty">Waiting for a tool result.</section>
    </main>
  </body>
</html>`;
}

function appCsp(config: ServerConfig): {
  resourceDomains: string[];
  connectDomains: string[];
} {
  const publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, "");
  return {
    resourceDomains: [publicBaseUrl],
    connectDomains: [publicBaseUrl],
  };
}

function uiBuildDirectory(): string {
  return fileURLToPath(new URL("../dist/ui", import.meta.url));
}

function setAssetHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

async function assertWorkspaceAppAssets(): Promise<void> {
  const entry = getWorkspaceAppManifestEntry();
  const candidates = [entry.file, ...(entry.css ?? [])].map(
    (assetPath) => new URL(`../dist/ui/${assetPath}`, import.meta.url),
  );

  for (const candidate of candidates) {
    await access(candidate);
  }
}

function processResult(snapshot: ProcessSnapshot): string {
  const status = snapshot.running
    ? `Process running with session ID ${snapshot.sessionId}.`
    : snapshot.signal
      ? `Process exited after signal ${snapshot.signal}.`
      : `Process exited with code ${snapshot.exitCode ?? "unknown"}.`;
  return snapshot.output ? `${snapshot.output.replace(/\n$/, "")}\n${status}` : status;
}

function processOutputSchema(): z.ZodRawShape {
  return resultOutputSchema({
    sessionId: z.number().optional(),
    running: z.boolean(),
    exitCode: z.number().int().optional(),
    signal: z.string().optional(),
    wallTimeMs: z.number().nonnegative(),
    outputTruncated: z.boolean(),
  });
}

function processToolResponse(
  tool: "exec_command" | "write_stdin",
  workspaceId: string,
  snapshot: ProcessSnapshot,
  summary: Record<string, unknown>,
) {
  const result = processResult(snapshot);
  const content = [textBlock(result)];
  const outputSummary = textSummary(snapshot.output ? [textBlock(snapshot.output)] : []);
  return {
    content,
    _meta: {
      tool,
      card: {
        workspaceId,
        summary: { ...summary, ...outputSummary },
        payload: { content },
      },
    },
    structuredContent: {
      result,
      sessionId: snapshot.sessionId,
      running: snapshot.running,
      exitCode: snapshot.exitCode,
      signal: snapshot.signal,
      wallTimeMs: snapshot.wallTimeMs,
      outputTruncated: snapshot.outputTruncated,
    },
  };
}

function registerCodexProcessTools(
  server: McpServer,
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  processSessions: ProcessSessionManager,
): void {
  registerAppTool(
    server,
    "exec_command",
    {
      title: "Execute command",
      description:
        "Run a command in a workspace only after the user explicitly asks for local command execution, such as inspection, tests, builds, package scripts, or a long-running process. Do not infer that permission from a request to analyze, review, or explain. Returns its result when it exits during the yield window, otherwise returns a sessionId for write_stdin.",
      inputSchema: {
        workspaceId: z.string().describe(workspaceIdDescription),
        cmd: z.string().min(1).describe("Shell command to execute."),
        tty: z
          .boolean()
          .optional()
          .describe("Allocate a pseudo-terminal for interactive commands. Defaults to false."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Initial PTY width. Defaults to 80."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Initial PTY height. Defaults to 24."),
        workingDirectory: z
          .string()
          .optional()
          .describe("Working directory relative to the workspace root. Defaults to the workspace root."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait before returning a running session. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, cmd, tty, columns, rows, workingDirectory, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(workspace, workingDirectory);
      const snapshot = await processSessions.start({
        workspaceId,
        command: cmd,
        cwd,
        workspaceRoot: workspace.root,
        tty,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "exec_command",
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: cmd,
        commandLength: cmd.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse("exec_command", workspaceId, snapshot, {
        command: cmd,
        workingDirectory: workingDirectory ?? ".",
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      });
    },
  );

  registerAppTool(
    server,
    "write_stdin",
    {
      title: "Write to process",
      description:
        "Poll a process returned by exec_command, or write characters only when the user explicitly requested the local process operation. Omit chars or pass an empty string to poll. Pass \\u0003 to send Ctrl-C.",
      inputSchema: {
        workspaceId: z.string().describe("Workspace identifier used to start the process."),
        sessionId: z.number().describe("Process session identifier returned by exec_command."),
        chars: z.string().optional().describe("Characters to write. Omit or pass an empty string to poll."),
        columns: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this width."),
        rows: z.number().int().min(1).max(1_000).optional().describe("Resize a PTY to this height."),
        yieldTimeMs: z
          .number()
          .int()
          .min(0)
          .max(30_000)
          .optional()
          .describe("Milliseconds to wait for process output or completion. Defaults to 10000."),
        maxOutputTokens: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe("Approximate output token budget. Defaults to 10000."),
      },
      outputSchema: processOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, sessionId, chars, columns, rows, yieldTimeMs, maxOutputTokens }) => {
      const startedAt = performance.now();
      workspaces.getWorkspace(workspaceId);
      const snapshot = await processSessions.write({
        workspaceId,
        sessionId,
        chars,
        columns,
        rows,
        yieldTimeMs,
        maxOutputTokens,
      });

      logToolCall(config, {
        tool: "write_stdin",
        workspaceId,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return processToolResponse("write_stdin", workspaceId, snapshot, {
        sessionId,
        charactersWritten: chars?.length ?? 0,
        running: snapshot.running,
        exitCode: snapshot.exitCode,
        wallTimeMs: snapshot.wallTimeMs,
      });
    },
  );
}

export function createMcpServer(
  config: ServerConfig,
  workspaces: WorkspaceRegistry,
  reviewCheckpoints: ReturnType<typeof createReviewCheckpointManager>,
  processSessions: ProcessSessionManager,
  localAgentProviders: LocalAgentProviderAvailability[],
  incomingArtifactAdapters: readonly IncomingArtifactAdapter[],
  codexThreads = new CodexThreadService(
    new CodexMobileBridgeClient(config.codexMobileUrl),
  ),
): McpServer {
  const server = new McpServer(
    {
      name: "devcodex",
      title: "DevCodex",
      version: "0.1.0",
      description:
        "Local project context and native Codex thread/turn control for ChatGPT. Discover and read threads, start or queue turns, steer active turns, inspect factual status, and interrupt exact turns through Codex Mobile.",
    },
    {
      instructions: serverInstructions(config),
    },
  );

  registerAppResource(
    server,
    "DevSpace Diff Card",
    WORKSPACE_APP_URI,
    {
      description: "Interactive card for viewing DevSpace file diffs.",
      _meta: {
        ui: {
          csp: appCsp(config),
        },
      },
    },
    async () => {
      await assertWorkspaceAppAssets();
      return {
        contents: [
          {
            uri: WORKSPACE_APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: workspaceAppHtml(config),
            _meta: {
              ui: {
                csp: appCsp(config),
              },
            },
          },
        ],
      };
    },
  );

  server.registerResource(
    "Workspace file",
    new ResourceTemplate(LOCAL_FILE_RESOURCE_TEMPLATE, { list: undefined }),
    {
      description:
        "Binary or text file exposed from an already-open DevSpace workspace. The URI carries an opaque workspace-scoped file key; reads are revalidated against the current workspace root.",
    },
    async (uri, variables) => {
      const workspaceId = resourceTemplateVariable(variables.workspaceId, "workspaceId");
      const fileKey = resourceTemplateVariable(variables.fileKey, "fileKey");
      const path = localFilePathFromResourceKey(fileKey);
      const file = await readLocalWorkspaceFile(
        workspaces,
        workspaceId,
        path,
        config.artifactMaxFileBytes,
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: file.mimeType,
            blob: file.data.toString("base64"),
            _meta: {
              name: file.name,
              size: file.size,
              modifiedAt: file.modifiedAt,
              workspaceId: file.workspaceId,
              path: file.path,
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    "open_workspace",
    {
      title: "Open workspace",
      description:
        "Start work in a project directory or isolated worktree when no usable workspaceId exists for it. During continued work, reuse the existing workspaceId instead of calling this tool again. By default this uses the actual checkout; set mode=\"worktree\" for isolated or parallel work.",
      inputSchema: {
        path: z
          .string()
          .describe(
            "Absolute path, or a leading-tilde home path such as ~/project, to a project directory inside an allowed root.",
          ),
        mode: z
          .enum(["checkout", "worktree"])
          .optional()
          .describe(
            "Defaults to checkout, which works in the actual directory. Use worktree for isolated or parallel Git work.",
          ),
        baseRef: z
          .string()
          .optional()
          .describe("Git ref to base a worktree on. Only used with mode=\"worktree\". Defaults to HEAD."),
      },
      outputSchema: {
        workspaceId: z.string(),
        root: z.string(),
        mode: z.enum(["checkout", "worktree"]),
        sourceRoot: z.string().optional(),
        worktree: z
          .object({
            path: z.string(),
            baseRef: z.string(),
            baseSha: z.string(),
            dirtySource: z.boolean(),
            detached: z.boolean(),
            managed: z.boolean(),
          })
          .optional(),
        agentsFiles: z.array(workspaceAgentsFileOutputSchema).optional(),
        availableAgentsFiles: z.array(workspaceAvailableAgentsFileOutputSchema).optional(),
        skills: z.array(workspaceSkillOutputSchema).optional(),
        agentProviders: z.array(workspaceLocalAgentProviderOutputSchema).optional(),
        agents: z.array(workspaceLocalAgentOutputSchema).optional(),
        skillDiagnostics: z.array(z.unknown()).optional(),
        instruction: z.string(),
      },
      ...toolWidgetDescriptorMeta(config, "workspace"),
      annotations: { readOnlyHint: true },
    },
    async ({ path, mode, baseRef }, { _meta }) => {
      const startedAt = performance.now();
      const {
        workspace,
        agentsFiles,
        availableAgentsFiles,
        workspaceReused,
        includeBootstrapContext,
      } = await workspaces.openWorkspace(
        { path, mode, baseRef },
        { conversationScopeId: openAiConversationScopeId(_meta) },
      );
      if (config.widgets === "changes") {
        await reviewCheckpoints.initializeWorkspace({
          workspaceId: workspace.id,
          root: workspace.root,
        });
      }
      const cardSkills = workspace.skills
        .filter((skill) => !skill.disableModelInvocation)
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: formatPathForPrompt(skill.filePath),
        }));
      const cardAgentProviders = config.subagents ? localAgentProviders : [];
      const cardAgents = workspace.agentProfiles.map((profile) => {
        const summary = summarizeLocalAgentProfile(profile);
        const availability = cardAgentProviders.find((provider) => provider.name === summary.provider);
        return {
          ...summary,
          providerAvailable: availability?.available,
          providerUnavailableReason: availability?.reason,
        };
      });
      const cardAgentsFiles = agentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
        content: file.content,
      }));
      const cardAvailableAgentsFiles = availableAgentsFiles.map((file) => ({
        path: formatAgentsPath(file.path, workspace.root),
      }));
      const visibleSkills = includeBootstrapContext ? cardSkills : [];
      const visibleAgentProviders = includeBootstrapContext ? cardAgentProviders : [];
      const visibleAgents = includeBootstrapContext ? cardAgents : [];
      const loadedAgentsFiles = includeBootstrapContext ? cardAgentsFiles : [];
      const availableAgentsFileOutputs = includeBootstrapContext ? cardAvailableAgentsFiles : [];
      const cardInstruction = config.skillsEnabled
        ? "Use this workspaceId for subsequent work in this project. Keep reusing it while working in this project. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file. When a task matches an available skill in skills, read its path before proceeding."
        : "Use this workspaceId for subsequent work in this project. Keep reusing it while working in this project. Follow loaded agentsFiles instructions. Before working under a path listed in availableAgentsFiles, read that instruction file.";
      const instruction = workspaceReused
        ? [
            `Workspace already open as ${workspace.id}.`,
            "Continue with this workspaceId.",
            "Keep following the project instructions, nested instruction files, skills, agent profiles, and diagnostics already provided for this workspace.",
          ].join("\n\n")
        : workspace.mode === "worktree"
          ? "Use this workspaceId for subsequent work in this isolated worktree. Keep reusing it while working in this worktree. Follow the project instructions, nested instruction files, skills, agent profiles, and diagnostics returned for it."
          : cardInstruction;
      const resultContent: ToolContent[] = [
        {
          type: "text" as const,
          text: [
            workspaceReused
              ? `Workspace already open as ${workspace.id}.`
              : workspace.mode === "worktree"
                ? `Opened isolated worktree workspace ${workspace.id}.`
                : `Opened workspace ${workspace.id}.`,
            `Root: ${workspace.root}`,
            `Mode: ${workspace.mode}`,
            loadedAgentsFiles.length > 0
              ? `Loaded project instructions: ${loadedAgentsFiles.map((file) => file.path).join(", ")}`
              : undefined,
            availableAgentsFileOutputs.length > 0
              ? `Available nested instructions: ${availableAgentsFileOutputs.map((file) => file.path).join(", ")}`
              : undefined,
            visibleSkills.length > 0
              ? `Available skills: ${visibleSkills.map((skill) => skill.name).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => provider.available)
              ? `Available subagent providers: ${visibleAgentProviders.filter((provider) => provider.available).map(formatAvailableAgentProvider).join(", ")}`
              : undefined,
            visibleAgentProviders.some((provider) => !provider.available)
              ? `Unavailable subagent providers: ${visibleAgentProviders.filter((provider) => !provider.available).map(formatUnavailableAgentProvider).join(", ")}`
              : undefined,
            visibleAgents.length > 0
              ? `Available subagent profiles: ${visibleAgents.map(formatVisibleAgent).join(", ")}`
              : undefined,
            instruction,
          ].filter(Boolean).join("\n"),
        },
      ];
      logToolCall(config, {
        tool: "open_workspace",
        workspaceId: workspace.id,
        path: workspace.root,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: resultContent,
        _meta: {
          tool: "open_workspace",
          card: {
            workspaceId: workspace.id,
            root: workspace.root,
            path: workspace.root,
            mode: workspace.mode,
            workspaceReused,
            includeBootstrapContext,
            sourceRoot: workspace.sourceRoot,
            worktree: workspace.worktree,
            agentsFiles: cardAgentsFiles,
            availableAgentsFiles: cardAvailableAgentsFiles,
            skills: cardSkills,
            agentProviders: cardAgentProviders,
            agents: cardAgents,
            instruction: cardInstruction,
            summary: {
              mode: workspace.mode,
              agentsFiles: cardAgentsFiles.length,
              availableAgentsFiles: cardAvailableAgentsFiles.length,
              skills: cardSkills.length,
              agentProviders: cardAgentProviders.length,
              agents: cardAgents.length,
            },
          },
        },
        structuredContent: {
          workspaceId: workspace.id,
          root: workspace.root,
          mode: workspace.mode,
          sourceRoot: workspace.sourceRoot,
          worktree: workspace.worktree,
          ...(includeBootstrapContext
            ? {
                agentsFiles: loadedAgentsFiles,
                availableAgentsFiles: availableAgentsFileOutputs,
                skills: visibleSkills,
                agentProviders: visibleAgentProviders,
                agents: visibleAgents,
                skillDiagnostics: workspace.skillDiagnostics,
              }
            : {}),
          instruction,
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.codexListThreads,
    {
      title: "List Codex threads",
      description:
        "List native Codex threads globally or filtered by exact cwd. This is the thread-first discovery entrypoint and does not require an open DevSpace workspace. It performs one thread/list request and does not fan out into per-thread status reads.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("Maximum threads to return. Defaults to 20."),
        cwd: z.string().trim().min(1).optional().describe("Optional exact cwd filter passed to native thread/list."),
      },
      outputSchema: {
        threads: z.array(z.object({
          threadId: z.string(),
          cwd: z.string().optional(),
          name: z.string().optional(),
          preview: z.string().optional(),
          updatedAt: z.number().optional(),
          status: z.string().optional(),
        })),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ limit, cwd }) => {
      const startedAt = performance.now();
      try {
        const threads = await codexThreads.listThreads({ limit: limit ?? 20, cwd });
        const result = threads.length > 0
          ? threads.map((thread) => [
              `Thread ID: ${thread.threadId}`,
              thread.cwd ? `cwd: ${thread.cwd}` : undefined,
              thread.name ? `Name: ${thread.name}` : undefined,
              thread.preview ? `Preview: ${thread.preview}` : undefined,
              thread.status ? `Status: ${thread.status}` : undefined,
            ].filter((line): line is string => Boolean(line)).join("\n")).join("\n\n")
          : "No Codex threads found.";
        logToolCall(config, { tool: toolNames.codexListThreads, path: cwd, success: true, durationMs: Math.round(performance.now() - startedAt) });
        return { content: [textBlock(result)], structuredContent: { threads } };
      } catch (error) {
        return codexToolFailure(config, toolNames.codexListThreads, startedAt, error, { path: cwd });
      }
    },
  );

  registerAppTool(
    server,
    toolNames.codexReadThread,
    {
      title: "Read Codex thread",
      description:
        "Read recent meaningful turns from one native Codex thread without opening its workspace. Returns user and agent messages while omitting reasoning, internal tool events, and large command logs.",
      inputSchema: {
        threadId: z.string().trim().min(1).describe("Native Codex thread ID returned by codex_list_threads."),
        maxTurns: z.number().int().min(1).max(20).optional().describe("Recent meaningful turns to return. Defaults to 2."),
      },
      outputSchema: {
        result: z.string(),
        cwd: z.string().optional(),
        thread: z.object({
          threadId: z.string(),
          cwd: z.string().optional(),
          name: z.string().optional(),
          preview: z.string().optional(),
          updatedAt: z.number().optional(),
          status: z.string().optional(),
        }),
        turns: z.array(z.object({
          turnId: z.string(),
          status: z.string().optional(),
          userMessage: z.string().optional(),
          agentMessage: z.string().optional(),
        })),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ threadId, maxTurns }) => {
      const startedAt = performance.now();
      try {
        const read = await codexThreads.readThread(threadId, maxTurns ?? 2);
        const result = formatThreadRead(read);
        logToolCall(config, { tool: toolNames.codexReadThread, path: read.cwd, success: true, durationMs: Math.round(performance.now() - startedAt) });
        return { content: [textBlock(result)], structuredContent: { result, ...read } };
      } catch (error) {
        return codexToolFailure(config, toolNames.codexReadThread, startedAt, error);
      }
    },
  );

  registerAppTool(
    server,
    toolNames.codexDispatch,
    {
      title: "Dispatch Codex turn",
      description:
        "Dispatch an explicitly user-confirmed prompt through Codex Mobile. target=new with mode=start creates a real native thread and first turn. target=thread with mode=start requires an idle thread, mode=queue uses the existing Codex Mobile queue, and mode=steer immediately appends input to the real active turn. No mode silently falls back to another.",
      inputSchema: {
        message: z.string().trim().min(1).max(12_000).describe("Exact prompt explicitly confirmed by the user."),
        target: z.discriminatedUnion("type", [
          z.object({
            type: z.literal("new"),
            workspaceId: z.string().trim().min(1).optional(),
            cwd: z.string().trim().min(1).optional(),
          }).refine((target) => Boolean(target.workspaceId) !== Boolean(target.cwd), {
            message: "target=new requires exactly one of workspaceId or cwd",
          }),
          z.object({ type: z.literal("thread"), threadId: z.string().trim().min(1) }),
        ]),
        mode: z.enum(["start", "queue", "steer"]),
      },
      outputSchema: {
        result: z.string(),
        threadId: z.string(),
        turnId: z.string().optional(),
        cwd: z.string().optional(),
        state: z.enum(CODEX_TURN_STATES),
      },
      _meta: {},
      annotations: CODEX_SEND_TOOL_ANNOTATIONS,
    },
    async ({ message, target, mode }) => {
      const startedAt = performance.now();
      try {
        if (target.type === "new" && mode !== "start") {
          throw new CodexMobileBridgeError("INVALID_MODE", "target=new supports mode=start only.");
        }
        const mobileTarget = target.type === "thread"
          ? { type: "thread" as const, threadId: target.threadId }
          : { type: "new" as const, cwd: await resolveCodexTargetCwd(workspaces, target) };
        const dispatched = await codexThreads.dispatch({ message, target: mobileTarget, mode });
        const result = [
          `Codex dispatch state: ${dispatched.state}`,
          `Thread ID: ${dispatched.threadId}`,
          dispatched.turnId ? `Turn ID: ${dispatched.turnId}` : undefined,
          dispatched.cwd ? `cwd: ${dispatched.cwd}` : undefined,
        ].filter((line): line is string => Boolean(line)).join("\n");
        logToolCall(config, { tool: toolNames.codexDispatch, path: dispatched.cwd, success: true, durationMs: Math.round(performance.now() - startedAt) });
        return { content: [textBlock(result)], structuredContent: { result, ...dispatched } };
      } catch (error) {
        return codexToolFailure(config, toolNames.codexDispatch, startedAt, error);
      }
    },
  );

  registerAppTool(
    server,
    toolNames.codexTurnStatus,
    {
      title: "Read Codex turn status",
      description:
        "Read factual native Codex turn state from Codex Mobile. With turnId, inspect that exact turn; otherwise return the active turn when present, then queued work, then the latest real turn. State is lightly normalized and never inferred from DevSpace-local task data.",
      inputSchema: {
        threadId: z.string().trim().min(1),
        turnId: z.string().trim().min(1).optional(),
      },
      outputSchema: {
        result: z.string(),
        threadId: z.string(),
        turnId: z.string().optional(),
        cwd: z.string().optional(),
        state: z.enum(CODEX_TURN_STATES),
        error: z.string().optional(),
        queuedCount: z.number().int().nonnegative().optional(),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ threadId, turnId }) => {
      const startedAt = performance.now();
      try {
        const status = await codexThreads.turnStatus(threadId, turnId);
        const result = [
          `Thread ID: ${status.threadId}`,
          status.turnId ? `Turn ID: ${status.turnId}` : undefined,
          `State: ${status.state}`,
          status.queuedCount === undefined ? undefined : `Queued: ${status.queuedCount}`,
          status.error ? `Error: ${status.error}` : undefined,
        ].filter((line): line is string => Boolean(line)).join("\n");
        logToolCall(config, { tool: toolNames.codexTurnStatus, path: status.cwd, success: true, durationMs: Math.round(performance.now() - startedAt) });
        return { content: [textBlock(result)], structuredContent: { result, ...status } };
      } catch (error) {
        return codexToolFailure(config, toolNames.codexTurnStatus, startedAt, error);
      }
    },
  );

  registerAppTool(
    server,
    toolNames.codexInterrupt,
    {
      title: "Interrupt Codex turn",
      description:
        "Interrupt one explicitly identified native Codex turn only after the user asks to stop it. Codex Mobile verifies that turnId belongs to threadId and is still the active turn; historical or cross-thread turns are rejected. This never changes permissions or approves requests.",
      inputSchema: {
        threadId: z.string().trim().min(1),
        turnId: z.string().trim().min(1),
      },
      outputSchema: {
        result: z.string(),
        threadId: z.string(),
        turnId: z.string(),
        cwd: z.string().optional(),
        state: z.enum(CODEX_TURN_STATES),
        error: z.string().optional(),
      },
      _meta: {},
      annotations: CODEX_SEND_TOOL_ANNOTATIONS,
    },
    async ({ threadId, turnId }) => {
      const startedAt = performance.now();
      try {
        const status = await codexThreads.interrupt(threadId, turnId);
        const result = `Interrupt requested for turn ${turnId} in thread ${threadId}. State: ${status.state}`;
        logToolCall(config, { tool: toolNames.codexInterrupt, path: status.cwd, success: true, durationMs: Math.round(performance.now() - startedAt) });
        return { content: [textBlock(result)], structuredContent: { result, ...status, turnId } };
      } catch (error) {
        return codexToolFailure(config, toolNames.codexInterrupt, startedAt, error);
      }
    },
  );

  registerAppTool(
    server,
    toolNames.read,
    {
      title: "Read file",
      description:
        [
          "Read a file in a workspace. Use this for file inspection instead of shell commands like cat or sed.",
          "Use this tool to inspect relevant AGENTS.md or CLAUDE.md files listed by open_workspace before working in nested directories.",
          config.skillsEnabled
            ? "If available skills were returned and a task matches one, read that skill's path before proceeding. Skill paths may be outside the workspace; only advertised SKILL.md files and files under already-loaded skill directories are readable."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      inputSchema: {
        workspaceId: z
          .string()
          .describe(workspaceIdDescription),
        path: z
          .string()
          .describe(
            config.skillsEnabled
              ? "File path to read, relative to the workspace root. May also be an advertised skill path from open_workspace skills."
              : "File path to read, relative to the workspace root.",
          ),
        offset: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("1-indexed line number to start reading from."),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of lines to read."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "read"),
      annotations: { readOnlyHint: true },
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const readPath = workspaces.resolveReadPath(workspace, input.path);

      const candidateMimeType = mimeTypeForPath(input.path);
      const shouldAutoRouteBinary = !readPath.skillRead
        && input.offset === undefined
        && input.limit === undefined
        && (
          isInlineImageMimeType(candidateMimeType)
          || isComplexBinaryMimeType(candidateMimeType)
        );

      if (shouldAutoRouteBinary) {
        try {
          if (isInlineImageMimeType(candidateMimeType)) {
            const file = await readLocalWorkspaceFile(
              workspaces,
              workspaceId,
              input.path,
              config.artifactMaxFileBytes,
            );
            const result = [
              `Local image: ${file.path}`,
              `MIME type: ${file.mimeType}`,
              `Size: ${file.size} bytes`,
            ].join("\n");
            const content: ToolContent[] = [
              textBlock(result),
              {
                type: "image",
                data: file.data.toString("base64"),
                mimeType: file.mimeType,
              },
            ];
            logToolCall(config, {
              tool: toolNames.read,
              workspaceId,
              path: input.path,
              success: true,
              durationMs: Math.round(performance.now() - startedAt),
            });
            return {
              content,
              structuredContent: { result },
            };
          }

          const file = await describeLocalWorkspaceFile(workspaces, workspaceId, input.path);
          if (file.size > config.artifactMaxFileBytes) {
            throw new Error(
              `File is too large to transfer (${file.size} bytes; limit ${config.artifactMaxFileBytes} bytes).`,
            );
          }
          const result = [
            `Resource uri: ${file.resourceUri}`,
            `Local workspace file: ${file.path}`,
            `MIME type: ${file.mimeType}`,
            `Size: ${file.size} bytes`,
          ].join("\n");
          const content: ToolContent[] = [
            textBlock(result),
            {
              type: "resource_link",
              uri: file.resourceUri,
              name: file.name,
              description: `Workspace file ${file.path}`,
              mimeType: file.mimeType,
              size: file.size,
              annotations: {
                audience: ["user", "assistant"],
                priority: 1,
                lastModified: file.modifiedAt,
              },
            },
          ];
          logToolCall(config, {
            tool: toolNames.read,
            workspaceId,
            path: input.path,
            success: true,
            durationMs: Math.round(performance.now() - startedAt),
          });
          return {
            content,
            structuredContent: { result },
          };
        } catch (error) {
          return localFileToolFailure(config, toolNames.read, startedAt, error, {
            workspaceId,
            path: input.path,
          });
        }
      }

      const response = await readFileTool(
        { ...input, path: readPath.absolutePath },
        {
          cwd: workspace.root,
          root: workspace.root,
          readRoots: readPath.readRoots,
        },
      );

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.read,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }
      workspaces.markReadPathLoaded(workspace, readPath);

      const summary = {
        ...textSummary(response.content),
        offset: input.offset ?? 1,
        limited: input.limit !== undefined,
      };
      logToolCall(config, {
        tool: toolNames.read,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.read,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.fileInfo,
    {
      title: "Inspect local file",
      description:
        "Inspect one file inside an open workspace without transferring its bytes. Use this before get_file for large or binary files to learn the normalized path, MIME type, size, and modification time.",
      inputSchema: {
        workspaceId: z.string().describe(workspaceIdDescription),
        path: z.string().min(1).describe("File path relative to the workspace root."),
      },
      outputSchema: {
        path: z.string(),
        name: z.string(),
        mimeType: z.string(),
        size: z.number().int().nonnegative(),
        modifiedAt: z.string(),
        resourceUri: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ workspaceId, path }) => {
      const startedAt = performance.now();
      try {
        const file = await describeLocalWorkspaceFile(workspaces, workspaceId, path);
        const result = {
          path: file.path,
          name: file.name,
          mimeType: file.mimeType,
          size: file.size,
          modifiedAt: file.modifiedAt,
          resourceUri: file.resourceUri,
        };
        logToolCall(config, {
          tool: toolNames.fileInfo,
          workspaceId,
          path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return {
          content: [
            textBlock([
              `Path: ${result.path}`,
              `Name: ${result.name}`,
              `MIME type: ${result.mimeType}`,
              `Size: ${result.size} bytes`,
              `Modified: ${result.modifiedAt}`,
            ].join("\n")),
          ],
          structuredContent: result,
        };
      } catch (error) {
        return localFileToolFailure(config, toolNames.fileInfo, startedAt, error, { workspaceId, path });
      }
    },
  );

  registerAppTool(
    server,
    toolNames.getFile,
    {
      title: "Expose local file",
      description:
        "Expose one existing workspace file to the MCP host as a resource link. Use this for PPT/PPTX, Word, PDF, Excel, archives, and other binary or complex files that the host should consume as a real file instead of reading as text. The file bytes are fetched lazily through resources/read and are limited by the configured artifact size limit.",
      inputSchema: {
        workspaceId: z.string().describe(workspaceIdDescription),
        path: z.string().min(1).describe("File path relative to the workspace root."),
      },
      outputSchema: {
        path: z.string(),
        name: z.string(),
        mimeType: z.string(),
        size: z.number().int().nonnegative(),
        modifiedAt: z.string(),
        resourceUri: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ workspaceId, path }) => {
      const startedAt = performance.now();
      try {
        const file = await describeLocalWorkspaceFile(workspaces, workspaceId, path);
        if (file.size > config.artifactMaxFileBytes) {
          throw new Error(
            `File is too large to transfer (${file.size} bytes; limit ${config.artifactMaxFileBytes} bytes).`,
          );
        }
        const result = {
          path: file.path,
          name: file.name,
          mimeType: file.mimeType,
          size: file.size,
          modifiedAt: file.modifiedAt,
          resourceUri: file.resourceUri,
        };
        const content: ToolContent[] = [
          textBlock([
            `Resource uri: ${file.resourceUri}`,
            `Local workspace file: ${file.path}`,
            `MIME type: ${file.mimeType}`,
            `Size: ${file.size} bytes`,
          ].join("\n")),
          {
            type: "resource_link",
            uri: file.resourceUri,
            name: file.name,
            description: `Workspace file ${file.path}`,
            mimeType: file.mimeType,
            size: file.size,
            annotations: {
              audience: ["user", "assistant"],
              priority: 1,
              lastModified: file.modifiedAt,
            },
          },
        ];
        logToolCall(config, {
          tool: toolNames.getFile,
          workspaceId,
          path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return { content, structuredContent: result };
      } catch (error) {
        return localFileToolFailure(config, toolNames.getFile, startedAt, error, { workspaceId, path });
      }
    },
  );

  registerAppTool(
    server,
    toolNames.getImage,
    {
      title: "Read local image",
      description:
        "Read a PNG, JPEG, GIF, or WebP file inside an open workspace and return its actual pixels to the MCP host. Use this when visual inspection matters; use get_file for other image formats or when the host needs the file itself.",
      inputSchema: {
        workspaceId: z.string().describe(workspaceIdDescription),
        path: z.string().min(1).describe("Image path relative to the workspace root."),
      },
      outputSchema: {
        path: z.string(),
        name: z.string(),
        mimeType: z.string(),
        size: z.number().int().nonnegative(),
        modifiedAt: z.string(),
      },
      _meta: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ workspaceId, path }) => {
      const startedAt = performance.now();
      try {
        const file = await readLocalWorkspaceFile(
          workspaces,
          workspaceId,
          path,
          config.artifactMaxFileBytes,
        );
        const supported = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
        if (!supported.has(file.mimeType)) {
          throw new Error(
            `Unsupported inline image type ${file.mimeType}. Use get_file to expose this file instead.`,
          );
        }
        const result = {
          path: file.path,
          name: file.name,
          mimeType: file.mimeType,
          size: file.size,
          modifiedAt: file.modifiedAt,
        };
        const content: ToolContent[] = [
          textBlock(`Local image: ${file.path}`),
          {
            type: "image",
            data: file.data.toString("base64"),
            mimeType: file.mimeType,
          },
        ];
        logToolCall(config, {
          tool: toolNames.getImage,
          workspaceId,
          path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });
        return { content, structuredContent: result };
      } catch (error) {
        return localFileToolFailure(config, toolNames.getImage, startedAt, error, { workspaceId, path });
      }
    },
  );

  if (config.toolMode !== "readonly") {
    registerAppTool(
      server,
      toolNames.putFile,
      {
        title: "Save host file to workspace",
        description:
          "Save one MCP-host-provided native file into an open local workspace only after the user explicitly asks for local file changes. This is the binary-file counterpart to write/apply_patch: use it for generated or modified PPTX, DOCX, PDF, XLSX, images, archives, and other files. Existing destinations are preserved by default; set overwrite=true only when the user explicitly requested replacement.",
        inputSchema: {
          file: openAIFileReferenceInputSchema.describe(
            "Native file value authorized and supplied by the MCP host.",
          ),
          workspaceId: z.string().describe(workspaceIdDescription),
          path: z.string().min(1).describe("Workspace-relative destination file path."),
          overwrite: z.boolean().optional().describe(
            "Replace an existing regular file. Defaults to false and should only be true when replacement is explicitly requested.",
          ),
        },
        outputSchema: {
          path: z.string(),
          size: z.number().int().nonnegative(),
          sha256: z.string(),
          overwritten: z.boolean(),
        },
        _meta: { "openai/fileParams": ["file"] },
        annotations: FILE_WRITEBACK_ANNOTATIONS,
      },
      async ({ file, workspaceId, path, overwrite }) => {
        const startedAt = performance.now();
        try {
          const result = await putWorkspaceFile({
            adapters: incomingArtifactAdapters,
            workspaces,
            workspaceId,
            file,
            path,
            overwrite: overwrite ?? false,
            maxFileBytes: config.artifactMaxFileBytes,
          });
          logToolCall(config, {
            tool: toolNames.putFile,
            workspaceId,
            path,
            success: true,
            durationMs: Math.round(performance.now() - startedAt),
          });
          return {
            content: [textBlock(JSON.stringify(result))],
            structuredContent: { ...result },
          };
        } catch (error) {
          return localFileToolFailure(config, toolNames.putFile, startedAt, error, { workspaceId, path });
        }
      },
    );
  }

  if (config.toolMode === "minimal" || config.toolMode === "full") {
  registerAppTool(
    server,
    toolNames.write,
    {
      title: "Write file",
      description:
        `Create or completely overwrite a file in a workspace only after the user explicitly asks for local file changes. Do not infer permission from a request to inspect, analyze, review, or explain. Prefer ${toolNames.edit} for targeted changes to existing files.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe(workspaceIdDescription),
        path: z
          .string()
          .describe("File path to write, relative to the workspace root."),
        content: z.string().describe("Complete new file content."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "write"),
      annotations: WRITE_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      workspaces.resolvePath(workspace, input.path);
      const response = await writeFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.write,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const patch = newFilePatch(input.path, input.content);
      const stats = countDiffStats(patch);
      const summary = {
        ...stats,
        lines: contentLineCount(input.content),
        characters: input.content.length,
      };
      logToolCall(config, {
        tool: toolNames.write,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.write,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              content: response.content,
              patch,
            },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );

  registerAppTool(
    server,
    toolNames.edit,
    {
      title: "Edit file",
      description:
        `Edit one file in a workspace only after the user explicitly asks for local file changes. Do not infer permission from a request to inspect, analyze, review, or explain. Prefer this over ${toolNames.write} for targeted changes. Each oldText must match a unique, non-overlapping region of the original file; merge nearby changes into one edit and keep oldText as small as possible while still unique.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe(workspaceIdDescription),
        path: z
          .string()
          .describe("File path to edit, relative to the workspace root."),
        edits: z
          .array(
            z.object({
              oldText: z
                .string()
                .describe(
                  "Exact text to replace. Must match uniquely in the original file.",
                ),
              newText: z.string().describe("Replacement text."),
            }),
          )
          .min(1),
      },
      outputSchema: resultOutputSchema({
        status: z.literal("applied"),
      }),
      ...toolWidgetDescriptorMeta(config, "edit"),
      annotations: EDIT_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      workspaces.resolvePath(workspace, input.path);
      const response = await editFileTool(input, {
        cwd: workspace.root,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.edit,
          workspaceId,
          path: input.path,
        }, response.content, startedAt);
        return response;
      }

      const stats = countDiffStats(
        response.details?.patch ?? response.details?.diff,
      );
      const summary = {
        ...stats,
        editCount: input.edits.length,
      };
      const editResultText = `Edited ${input.path} (+${stats.additions} -${stats.removals}).`;
      const editContent = [textBlock(editResultText)];
      logToolCall(config, {
        tool: toolNames.edit,
        workspaceId,
        path: input.path,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        content: editContent,
        _meta: {
          tool: toolNames.edit,
          card: {
            workspaceId,
            path: input.path,
            summary,
            payload: {
              diff: response.details?.diff,
              patch: response.details?.patch,
            },
          },
        },
        structuredContent: {
          status: "applied",
          result: contentText(editContent),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex") {
    registerAppTool(
      server,
      "apply_patch",
      {
        title: "Apply patch",
        description:
          "Apply one Codex-style patch in a workspace only after the user explicitly asks for local file changes. Do not infer permission from a request to inspect, analyze, review, or explain. Supports adding, overwriting, updating, deleting, and moving files. Use this for all file modifications. Paths must be relative to the workspace.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe(workspaceIdDescription),
          patch: z
            .string()
            .describe("Patch text enclosed by *** Begin Patch and *** End Patch markers."),
        },
        outputSchema: resultOutputSchema({
          additions: z.number(),
          removals: z.number(),
          files: z.array(
            z.object({
              path: z.string(),
              previousPath: z.string().optional(),
              operation: z.enum(["add", "update", "delete", "move"]),
            }),
          ),
        }),
        ...toolWidgetDescriptorMeta(config, "edit"),
        annotations: EDIT_TOOL_ANNOTATIONS,
      },
      async ({ workspaceId, patch }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const applied = await applyPatch(workspace.root, patch);
        const paths = applied.files.map((file) => file.path).join(", ");
        const result = `Applied patch to ${applied.files.length} file(s): ${paths}`;
        const content = [textBlock(result)];
        const displayPath = applied.files.length === 1
          ? applied.files[0]?.path
          : `${applied.files.length} files`;

        logToolCall(config, {
          tool: "apply_patch",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "apply_patch",
            card: {
              workspaceId,
              path: displayPath,
              summary: {
                files: applied.files.length,
                additions: applied.additions,
                removals: applied.removals,
              },
              files: applied.files,
              payload: { patch: applied.patch },
            },
          },
          structuredContent: {
            result,
            additions: applied.additions,
            removals: applied.removals,
            files: applied.files,
          },
        };
      },
    );
  }

  if (config.widgets === "changes") {
    registerAppTool(
      server,
      "show_changes",
      {
        title: "Show changes",
        description:
          "Show the changes made in this turn for an open workspace. Call this once after the final related file change and before your final response so the user can review the combined diff. Do not call it after each individual file change.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe(workspaceIdDescription),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "show_changes"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        const review = await reviewCheckpoints.reviewChanges({
          workspaceId,
          root: workspace.root,
          markReviewed: true,
        });

        const content = [textBlock(review.result)];
        logToolCall(config, {
          tool: "show_changes",
          workspaceId,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          content,
          _meta: {
            tool: "show_changes",
            card: {
              workspaceId,
              summary: review.summary,
              files: review.files,
              payload: {
                patch: review.patch,
              },
            },
          },
          structuredContent: {
            result: contentText(content),
          },
        };
      },
    );
  }

  if (config.toolMode === "readonly" || config.toolMode === "full" || config.toolMode === "codex") {
    registerAppTool(
      server,
      toolNames.grep,
      {
        title: "Grep",
        description:
          "Search file contents in a workspace. Use this before broad reads when looking for symbols, text, or usage sites. Respects project ignore rules.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe(workspaceIdDescription),
          pattern: z.string().describe("Search pattern."),
          path: z
            .string()
            .optional()
            .describe(
              "Optional path or glob scope relative to the workspace root.",
            ),
          include: z.string().optional().describe("Optional include glob."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await grepFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.grep,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.grep,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.grep,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );

    registerAppTool(
      server,
      toolNames.glob,
      {
        title: "Glob",
        description:
          "Find files by glob pattern in a workspace. Use this to discover filenames or narrow file sets before reading. Respects project ignore rules.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe(workspaceIdDescription),
          pattern: z.string().describe("File glob pattern."),
          path: z
            .string()
            .optional()
            .describe("Optional path scope relative to the workspace root."),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "search"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        if (input.path) workspaces.resolvePath(workspace, input.path);
        const response = await findFilesTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.glob,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = {
          pattern: input.pattern,
          scope: input.path ?? ".",
          ...textSummary(response.content),
        };
        logToolCall(config, {
          tool: toolNames.glob,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.glob,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );

    registerAppTool(
      server,
      toolNames.ls,
      {
        title: "Ls",
        description:
          "List a directory in a workspace. Use this for directory inspection before reading files.",
        inputSchema: {
          workspaceId: z
            .string()
            .describe(workspaceIdDescription),
          path: z
            .string()
            .describe(
              "Directory path to list, relative to the workspace root.",
            ),
        },
        outputSchema: resultOutputSchema(),
        ...toolWidgetDescriptorMeta(config, "directory"),
        annotations: { readOnlyHint: true },
      },
      async ({ workspaceId, ...input }) => {
        const startedAt = performance.now();
        const workspace = workspaces.getWorkspace(workspaceId);
        workspaces.resolvePath(workspace, input.path);
        const response = await listDirectoryTool(input, {
          cwd: workspace.root,
          root: workspace.root,
        });

        if (response.isError) {
          logFailedToolResponse(config, {
            tool: toolNames.ls,
            workspaceId,
            path: input.path,
          }, response.content, startedAt);
          return response;
        }

        const summary = textSummary(response.content);
        logToolCall(config, {
          tool: toolNames.ls,
          workspaceId,
          path: input.path,
          success: true,
          durationMs: Math.round(performance.now() - startedAt),
        });

        return {
          ...response,
          _meta: {
            tool: toolNames.ls,
            card: {
              workspaceId,
              path: input.path,
              summary,
              payload: { content: response.content },
            },
          },
          structuredContent: {
            result: contentText(response.content),
          },
        };
      },
    );
  }

  if (config.toolMode === "minimal" || config.toolMode === "full") {
  registerAppTool(
    server,
    toolNames.shell,
    {
      title: "Bash",
      description: config.toolMode !== "full"
        ? `Run a shell command in a workspace only after the user explicitly asks for local command execution. Do not infer that permission from a request to inspect, analyze, review, or explain. Use only for tests, builds, git inspection, package scripts, search, file discovery, and directory inspection. In minimal tool mode, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} are disabled; use command-line tools such as grep, rg, find, ls, and tree for those read-only inspection actions. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read} for direct file reads. This is powerful execution and should only be exposed behind strong authentication.`
        : `Run a shell command in a workspace only after the user explicitly asks for local command execution. Do not infer that permission from a request to inspect, analyze, review, or explain. Use only for tests, builds, git inspection, package scripts, and commands that are better executed by the shell. Do not use ${toolNames.shell} to create or modify files. Do not use shell redirection, heredocs, tee, sed -i, perl -i, node/python/ruby scripts, or generated scripts to write project files; use ${toolNames.edit} for targeted changes and ${toolNames.write} for new files or full rewrites. Prefer ${toolNames.read}, ${toolNames.grep}, ${toolNames.glob}, and ${toolNames.ls} for file inspection. This is powerful execution and should only be exposed behind strong authentication.`,
      inputSchema: {
        workspaceId: z
          .string()
          .describe(workspaceIdDescription),
        command: z
          .string()
          .describe(
            `Shell command to run after the user explicitly requests local command execution. Must not create or modify project files; use ${toolNames.edit} or ${toolNames.write} for file changes.`,
          ),
        workingDirectory: z
          .string()
          .optional()
          .describe(
            "Optional working directory relative to the workspace root. Defaults to the workspace root.",
          ),
        timeout: z
          .number()
          .positive()
          .max(300)
          .optional()
          .describe("Timeout in seconds. Defaults to 30, max 300."),
      },
      outputSchema: resultOutputSchema(),
      ...toolWidgetDescriptorMeta(config, "shell"),
      annotations: SHELL_TOOL_ANNOTATIONS,
    },
    async ({ workspaceId, workingDirectory, ...input }) => {
      const startedAt = performance.now();
      const workspace = workspaces.getWorkspace(workspaceId);
      const cwd = workspaces.resolveWorkingDirectory(
        workspace,
        workingDirectory,
      );
      const response = await runShellTool(input, {
        cwd,
        root: workspace.root,
      });

      if (response.isError) {
        logFailedToolResponse(config, {
          tool: toolNames.shell,
          workspaceId,
          workingDirectory: workingDirectory ?? ".",
          command: input.command,
          commandLength: input.command.length,
        }, response.content, startedAt);
        return response;
      }

      const summary = {
        command: input.command,
        workingDirectory: workingDirectory ?? ".",
        ...textSummary(response.content),
      };
      logToolCall(config, {
        tool: toolNames.shell,
        workspaceId,
        workingDirectory: workingDirectory ?? ".",
        command: input.command,
        commandLength: input.command.length,
        success: true,
        durationMs: Math.round(performance.now() - startedAt),
      });

      return {
        ...response,
        _meta: {
          tool: toolNames.shell,
          card: {
            workspaceId,
            path: workingDirectory,
            summary,
            payload: { content: response.content },
          },
        },
        structuredContent: {
          result: contentText(response.content),
        },
      };
    },
  );
  }

  if (config.toolMode === "codex") {
    registerCodexProcessTools(server, config, workspaces, processSessions);
  }

  if (config.artifactsEnabled && isArtifactDownloadSupportedPlatform()) {
    registerArtifactTools(server, {
      config,
      workspaces,
      incomingArtifactAdapters,
    });
  }

  return server;
}

export interface CreateServerOptions {
  incomingArtifactAdapters?: readonly IncomingArtifactAdapter[];
}

export function createServer(
  config = loadConfig(),
  options: CreateServerOptions = {},
): RunningServer {
  const incomingArtifactAdapters = options.incomingArtifactAdapters
    ?? [createOpenAIIncomingArtifactAdapter()];
  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));
  const app = createMcpExpressApp({
    host: config.host,
    ...(allowedHosts ? { allowedHosts } : {}),
  });
  const transports = new McpSessionRegistry<Transport>();
  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);
  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "devspace"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });
  const workspaceStore = createWorkspaceStore(config.stateDir);
  const codexThreads = new CodexThreadService(
    new CodexMobileBridgeClient(config.codexMobileUrl),
  );
  const workspaces = new WorkspaceRegistry(config, workspaceStore, codexThreads);
  const reviewCheckpoints = createReviewCheckpointManager();
  const processSessions = new ProcessSessionManager();
  const localAgentProviders = config.subagents
    ? getLocalAgentProviderAvailabilitySnapshot()
    : [];

  const logSessionCloseResults = (
    reason: "idle_timeout" | "server_shutdown",
    results: McpSessionCloseResult[],
  ) => {
    for (const result of results) {
      if (result.error) {
        logEvent(config.logging, "warn", "mcp_session_close_failed", {
          reason,
          sessionIdPrefix: sessionIdPrefix(result.sessionId),
          error:
            result.error instanceof Error
              ? result.error.message
              : String(result.error),
        });
        continue;
      }

      logEvent(config.logging, "info", "mcp_session_closed", {
        reason,
        sessionIdPrefix: sessionIdPrefix(result.sessionId),
      });
    }
  };

  const sessionCleanupTimer = setInterval(() => {
    void transports
      .closeIdle(MCP_SESSION_IDLE_TIMEOUT_MS)
      .then((results) => logSessionCloseResults("idle_timeout", results));
  }, MCP_SESSION_CLEANUP_INTERVAL_MS);
  sessionCleanupTimer.unref();

  if (config.logging.trustProxy) {
    app.set("trust proxy", true);
  }

  app.use((req, res, next) => {
    const requestId = randomUUID();
    const startedAt = performance.now();
    res.locals.requestId = requestId;

    res.on("finish", () => {
      const path = requestPath(req);
      if (!config.logging.requests) return;
      if (!config.logging.assets && path.startsWith("/mcp-app-assets")) return;

      logEvent(config.logging, "info", "http_request", {
        requestId,
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ...requestLogFields(req, config),
      });
    });

    next();
  });

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: new URL(config.publicBaseUrl),
      baseUrl: new URL(config.publicBaseUrl),
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: "DevSpace",
    }),
  );

  app.options("/mcp-app-assets/{*asset}", (_req, res) => {
    setAssetHeaders(res);
    res.sendStatus(204);
  });

  app.use(
    "/mcp-app-assets",
    express.static(uiBuildDirectory(), {
      immutable: true,
      maxAge: "1y",
      fallthrough: false,
      setHeaders: setAssetHeaders,
    }),
  );

  const healthPayload = () => ({
    ok: true,
    name: "devspace",
    service: "mcp",
    mcpPath: "/mcp",
    publicBaseUrl: config.publicBaseUrl,
    oauth: {
      enabled: true,
      resource: resourceServerUrl.toString(),
    },
  });

  app.get("/healthz", (_req, res) => {
    res.json(healthPayload());
  });

  // Keep readiness separate so supervisors can distinguish a live process from
  // an HTTP server that has not finished binding its MCP route.
  app.get("/readyz", (_req, res) => {
    res.status(200).json(healthPayload());
  });

  app.all("/mcp", async (req, res) => {
    const requestId = res.locals.requestId as string | undefined;
    const sessionId = req.header("mcp-session-id");
    const initializeRequest = req.method === "POST" && isInitializeRequest(req.body);
    const tunnelAuthorized = config.tunnelAuthToken !== undefined
      && (req.header("x-devspace-tunnel-token") === config.tunnelAuthToken
        || req.header("authorization") === `Bearer ${config.tunnelAuthToken}`);

    if (!tunnelAuthorized) {
      await new Promise<void>((resolve, reject) => {
        bearerAuth(req, res, (error?: unknown) => {
          if (error) reject(error);
          else resolve();
        });
      });
      if (res.headersSent) return;
    }

    if (!tunnelAuthorized && (!req.auth?.resource || !checkResourceAllowed({ requestedResource: req.auth.resource, configuredResource: resourceServerUrl }))) {
      logEvent(config.logging, "warn", "auth_denied", {
        requestId,
        method: req.method,
        path: requestPath(req),
        reason: "invalid_oauth_resource",
        ...requestLogFields(req, config),
      });
      sendJsonRpcError(res, 401, -32001, "Unauthorized");
      return;
    }

    logEvent(config.logging, "debug", "mcp_request", {
      requestId,
      method: req.method,
      sessionIdPresent: Boolean(sessionId),
      sessionIdPrefix: sessionIdPrefix(sessionId),
      isInitialize: initializeRequest,
    });

    try {
      let transport: Transport | undefined;

      if (sessionId) {
        transport = transports.get(sessionId);
        if (!transport) {
          sendJsonRpcError(res, 404, -32000, "Unknown MCP session");
          return;
        }
      } else if (initializeRequest) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            if (transport) transports.register(newSessionId, transport);
            logEvent(config.logging, "info", "mcp_session_created", {
              requestId,
              sessionIdPrefix: sessionIdPrefix(newSessionId),
              ...requestLogFields(req, config),
            });
          },
        });

        transport.onclose = () => {
          const closedSessionId = transport?.sessionId;
          if (closedSessionId && transports.remove(closedSessionId)) {
            logEvent(config.logging, "info", "mcp_session_closed", {
              reason: "transport_close",
              sessionIdPrefix: sessionIdPrefix(closedSessionId),
            });
          }
        };

        const server = createMcpServer(
          config,
          workspaces,
          reviewCheckpoints,
          processSessions,
          localAgentProviders,
          incomingArtifactAdapters,
          codexThreads,
        );
        await server.connect(transport);
      } else {
        sendJsonRpcError(res, 400, -32000, "No valid MCP session");
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      }
    }
  });

  let closePromise: Promise<void> | undefined;
  return {
    app,
    config,
    localAgentProviders,
    close: () => {
      closePromise ??= (async () => {
        clearInterval(sessionCleanupTimer);
        const results = await transports.closeAll();
        logSessionCloseResults("server_shutdown", results);
        processSessions.shutdown();
        await codexThreads.close();
        oauthProvider.close();
        workspaceStore.close?.();
      })();
      return closePromise;
    },
  };
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;

  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);
  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, close, localAgentProviders } = createServer();
  const httpServer = app.listen(config.port, config.host, () => {
    console.log(
      `devspace listening on http://${config.host}:${config.port}/mcp`,
    );
    console.log(`allowed roots: ${config.allowedRoots.join(", ")}`);
    console.log("auth: oauth owner-token flow required");
    console.log(`logging: ${config.logging.level} ${config.logging.format}`);
    console.log(`request logging: ${config.logging.requests ? "enabled" : "disabled"}`);
    console.log(`asset logging: ${config.logging.assets ? "enabled" : "disabled"}`);
    console.log(`trust proxy: ${config.logging.trustProxy ? "enabled" : "disabled"}`);
    const artifactDownloadStatus = !config.artifactsEnabled
      ? "disabled"
      : isArtifactDownloadSupportedPlatform()
        ? "enabled"
        : `unsupported on ${process.platform}`;
    console.log(`native artifact download: ${artifactDownloadStatus}`);
    if (config.subagents) {
      console.log(`subagent providers: ${formatLocalAgentProviderAvailabilitySummary(localAgentProviders)}`);
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await shutdownHttpServer(httpServer, close);
    process.exit(0);
  };
  const handleShutdown = () => {
    void shutdown().catch((error) => {
      console.error("devspace shutdown failed", error);
      process.exit(1);
    });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}
