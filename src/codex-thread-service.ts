import { normalize } from "node:path";
import {
  CodexMobileBridgeClient,
  type CodexDispatchRequest,
  type CodexDispatchResult,
  type CodexMobileBridgeApi,
  type CodexTurnStatusResult,
} from "./codex-mobile-bridge.js";

export interface CodexThreadSummary {
  threadId: string;
  cwd?: string;
  name?: string;
  preview?: string;
  updatedAt?: number;
  status?: string;
}

export interface CodexThreadTurn {
  turnId: string;
  status?: string;
  userMessage?: string;
  agentMessage?: string;
}

export interface CodexThreadReadResult {
  cwd?: string;
  thread: CodexThreadSummary;
  turns: CodexThreadTurn[];
}

export function normalizeWorkspacePath(value: string): string {
  const slashNormalized = value.replace(/[\\/]+/g, "/");
  const normalized = normalize(slashNormalized).replace(/[\\/]+/g, "/");
  const withoutTrailingSlash = normalized.length > 1 ? normalized.replace(/\/$/, "") : normalized;
  return process.platform === "win32" ? withoutTrailingSlash.toLowerCase() : withoutTrailingSlash;
}

export function extractThreadSummaries(value: unknown, limit = 20): CodexThreadSummary[] {
  const record = asRecord(value);
  const entries = Array.isArray(record?.data)
    ? record.data
    : Array.isArray(value)
      ? value
      : [];
  return entries
    .map(toThreadSummary)
    .filter((thread): thread is CodexThreadSummary => Boolean(thread))
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
    .slice(0, Math.max(1, limit));
}

export function extractThreadTurns(value: unknown, maxTurns = 2): CodexThreadTurn[] {
  const thread = asRecord(asRecord(value)?.thread) ?? asRecord(value) ?? {};
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  return turns
    .map(toThreadTurn)
    .filter((turn): turn is CodexThreadTurn => Boolean(turn))
    .slice(-Math.max(1, Math.min(20, maxTurns)));
}

export function formatThreadRead(result: CodexThreadReadResult): string {
  const header = [
    `Codex thread: ${result.thread.name ?? result.thread.preview ?? result.thread.threadId}`,
    `Thread ID: ${result.thread.threadId}`,
    result.cwd ? `Workspace cwd: ${result.cwd}` : undefined,
  ].filter((line): line is string => Boolean(line));
  const turns = result.turns.flatMap((turn, index) => [
    `Turn ${index + 1}: ${turn.turnId}`,
    turn.status ? `Status: ${turn.status}` : undefined,
    turn.userMessage ? `User: ${turn.userMessage}` : undefined,
    turn.agentMessage ? `Codex: ${turn.agentMessage}` : undefined,
  ].filter((line): line is string => Boolean(line)));
  return [...header, ...(turns.length > 0 ? ["", ...turns] : ["", "No readable user/Codex turns found."])].join("\n");
}

export class CodexThreadService {
  private trustedWorkspaceRoots: string[] = [];

  constructor(private readonly client: CodexMobileBridgeApi = new CodexMobileBridgeClient()) {}

  async listThreads(input: { limit?: number; cwd?: string } = {}): Promise<CodexThreadSummary[]> {
    const listed = await this.client.listThreads(input);
    return extractThreadSummaries(listed, input.limit ?? 20);
  }

  async listExactWorkspaceRoots(): Promise<readonly string[]> {
    const threads = await this.listThreads({ limit: 100 });
    this.trustedWorkspaceRoots = Array.from(new Set(
      threads.map((thread) => thread.cwd).filter((cwd): cwd is string => Boolean(cwd)),
    ));
    return this.trustedWorkspaceRoots;
  }

  getCachedExactWorkspaceRoots(): readonly string[] {
    return this.trustedWorkspaceRoots;
  }

  async readThread(threadId: string, maxTurns = 2): Promise<CodexThreadReadResult> {
    const read = await this.client.readThread(threadId);
    const thread = threadFromReadResponse(read);
    if (!thread) throw new Error(`Codex Mobile returned no thread for ${threadId}.`);
    return {
      cwd: thread.cwd,
      thread,
      turns: extractThreadTurns(read, maxTurns),
    };
  }

  dispatch(input: CodexDispatchRequest): Promise<CodexDispatchResult> {
    return this.client.dispatch(input);
  }

  turnStatus(threadId: string, turnId?: string): Promise<CodexTurnStatusResult> {
    return this.client.turnStatus(threadId, turnId);
  }

  interrupt(threadId: string, turnId: string): Promise<CodexTurnStatusResult> {
    return this.client.interrupt(threadId, turnId);
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

function threadFromReadResponse(value: unknown): CodexThreadSummary | null {
  const record = asRecord(asRecord(value)?.thread) ?? asRecord(value);
  if (!record) return null;
  return toThreadSummary(record);
}

function toThreadSummary(value: unknown): CodexThreadSummary | null {
  const record = asRecord(value);
  if (!record) return null;
  const threadId = stringValue(record.id ?? record.threadId);
  if (!threadId) return null;
  return {
    threadId,
    cwd: stringValue(record?.cwd),
    name: trimAndLimit(stringValue(record?.name), 200) || undefined,
    preview: trimAndLimit(stringValue(record?.preview), 500) || undefined,
    updatedAt: timestampValue(record?.updatedAt ?? record?.updated_at),
    status: threadStatus(record),
  };
}

function toThreadTurn(value: unknown): CodexThreadTurn | null {
  const record = asRecord(value);
  const turnId = stringValue(record?.id);
  if (!record || !turnId) return null;
  const userParts: string[] = [];
  const agentParts: string[] = [];
  const items = Array.isArray(record.items) ? record.items : [];
  for (const item of items) {
    const itemRecord = asRecord(item);
    if (itemRecord?.type === "userMessage") {
      const text = collectText(itemRecord.content).trim();
      if (text) userParts.push(text);
    } else if (itemRecord?.type === "agentMessage") {
      const text = stringValue(itemRecord.text);
      if (text) agentParts.push(text);
    }
  }
  if (userParts.length === 0 && agentParts.length === 0) return null;
  return {
    turnId,
    ...(stringValue(record.status) ? { status: stringValue(record.status) } : {}),
    userMessage: trimAndLimit(userParts.join("\n\n")) || undefined,
    agentMessage: trimAndLimit(agentParts.join("\n\n")) || undefined,
  };
}

function threadStatus(record: Record<string, unknown>): string | undefined {
  const status = asRecord(record.status);
  return stringValue(status?.type ?? record.status);
}

function collectText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(collectText).filter(Boolean).join("\n");
  const record = asRecord(value);
  if (!record) return "";
  if (record.type === "text" && typeof record.text === "string") return record.text;
  for (const key of ["text", "content", "parts", "message", "input"]) {
    const text = collectText(record[key]);
    if (text) return text;
  }
  return "";
}

function trimAndLimit(value: string | undefined, max = 4000): string {
  const trimmed = value?.trim() ?? "";
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function timestampValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1_000_000_000_000 ? value * 1_000 : value;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  return undefined;
}
