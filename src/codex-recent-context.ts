import { normalize } from "node:path";
import {
  CodexAppServerClient,
  type CodexObservedTurn,
} from "./codex-app-server.js";

export interface CodexThreadSummary {
  threadId: string;
  cwd?: string;
  name?: string;
  preview?: string;
  updatedAt?: number;
}

export interface CodexRecentTurn {
  turnId?: string;
  status?: string;
  user?: string;
  agent?: string;
}

export interface CodexRecentContextResult {
  cwd?: string;
  thread: CodexThreadSummary | null;
  turns: CodexRecentTurn[];
}

export type CodexRemoteTurnStatus = "running" | "completed" | "waiting_for_approval" | "failed";

export interface CodexTurnStatus {
  turnId?: string;
  status: CodexRemoteTurnStatus;
  error?: string;
}

export interface CodexSendMessageResult {
  cwd?: string;
  thread: CodexThreadSummary;
  turn: CodexTurnStatus;
}

export interface CodexAppServerApi {
  listThreads(limit?: number): Promise<unknown>;
  readThread(threadId: string): Promise<unknown>;
  resumeThread(threadId: string): Promise<unknown>;
  startTurn(input: { threadId: string; items: Array<{ type: "text"; text: string }> }): Promise<unknown>;
  getObservedTurn(threadId: string, turnId?: string): CodexObservedTurn | undefined;
  isWaitingForApproval(threadId: string, turnId?: string): boolean;
  close(): Promise<void>;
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

export function selectLatestThread(value: unknown, cwd?: string): CodexThreadSummary | null {
  const threads = extractThreadSummaries(value, Number.MAX_SAFE_INTEGER);
  if (!cwd) return threads[0] ?? null;
  return threads.find(
    (thread) => thread.cwd && normalizeWorkspacePath(thread.cwd) === normalizeWorkspacePath(cwd),
  ) ?? null;
}

export function extractRecentTurns(value: unknown, maxTurns = 2): CodexRecentTurn[] {
  const thread = asRecord(asRecord(value)?.thread) ?? asRecord(value) ?? {};
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  return turns
    .map(toRecentTurn)
    .filter((turn): turn is CodexRecentTurn => Boolean(turn && (turn.user || turn.agent)))
    .slice(-Math.max(1, Math.min(20, maxTurns)));
}

export function formatRecentContext(context: CodexRecentContextResult): string {
  if (!context.thread) {
    return context.cwd
      ? `No Codex thread found for workspace cwd: ${context.cwd}`
      : "No recent Codex thread found.";
  }

  const header = [
    `Codex thread: ${context.thread.name ?? context.thread.preview ?? context.thread.threadId}`,
    `Thread ID: ${context.thread.threadId}`,
    context.cwd ? `Workspace cwd: ${context.cwd}` : undefined,
  ].filter((line): line is string => Boolean(line));
  const turns = context.turns.flatMap((turn, index) => [
    `Turn ${index + 1}:`,
    turn.user ? `User: ${turn.user}` : undefined,
    turn.agent ? `Codex: ${turn.agent}` : undefined,
  ].filter((line): line is string => Boolean(line)));
  return [...header, ...(turns.length > 0 ? ["", ...turns] : ["", "No readable user/Codex turns found."])].join("\n");
}

export class CodexRecentContextService {
  private trustedWorkspaceRoots: string[] = [];

  constructor(private readonly client: CodexAppServerApi = new CodexAppServerClient()) {}

  async listRecentThreads(limit = 20): Promise<CodexThreadSummary[]> {
    const listed = await this.client.listThreads(limit);
    return extractThreadSummaries(listed, limit);
  }

  async listExactWorkspaceRoots(): Promise<readonly string[]> {
    const threads = await this.listRecentThreads(20);
    this.trustedWorkspaceRoots = Array.from(new Set(
      threads.map((thread) => thread.cwd).filter((cwd): cwd is string => Boolean(cwd)),
    ));
    return this.trustedWorkspaceRoots;
  }

  getCachedExactWorkspaceRoots(): readonly string[] {
    return this.trustedWorkspaceRoots;
  }

  async read(input: {
    threadId?: string;
    cwd?: string;
    maxTurns?: number;
  } = {}): Promise<CodexRecentContextResult> {
    let thread: CodexThreadSummary | null;

    if (input.threadId) {
      const read = await this.client.readThread(input.threadId);
      thread = threadFromReadResponse(read) ?? { threadId: input.threadId };
      return {
        cwd: thread.cwd,
        thread,
        turns: extractRecentTurns(read, input.maxTurns ?? 2),
      };
    }

    const listed = await this.client.listThreads(20);
    thread = selectLatestThread(listed, input.cwd);
    if (!thread) return { cwd: input.cwd, thread: null, turns: [] };

    const read = await this.client.readThread(thread.threadId);
    const readThread = threadFromReadResponse(read);
    thread = readThread ? { ...thread, ...readThread } : thread;
    return {
      cwd: thread.cwd ?? input.cwd,
      thread,
      turns: extractRecentTurns(read, input.maxTurns ?? 2),
    };
  }

  async sendMessage(threadId: string, message: string): Promise<CodexSendMessageResult> {
    const resumed = await this.client.resumeThread(threadId);
    const thread = threadFromReadResponse(resumed) ?? { threadId };
    const started = await this.client.startTurn({
      threadId,
      items: [{ type: "text", text: message }],
    });
    const rawTurn = extractRawTurnStatus(started);
    return {
      cwd: thread.cwd,
      thread,
      turn: normalizeTurnStatus(
        rawTurn,
        this.client.isWaitingForApproval(threadId, rawTurn.turnId),
      ),
    };
  }

  async readTurnStatus(threadId: string, turnId?: string): Promise<{
    thread: CodexThreadSummary;
    turn: CodexTurnStatus | null;
  }> {
    const read = await this.client.readThread(threadId);
    const thread = threadFromReadResponse(read) ?? { threadId };
    const persisted = extractLatestRawTurnStatus(read, turnId);
    const observed = this.client.getObservedTurn(threadId, turnId);
    const rawTurn = preferObservedTurn(persisted, observed);
    if (!rawTurn) return { thread, turn: null };
    return {
      thread,
      turn: normalizeTurnStatus(
        rawTurn,
        threadIsWaitingForApproval(read) ||
          this.client.isWaitingForApproval(threadId, rawTurn.turnId ?? turnId),
      ),
    };
  }

  close(): Promise<void> {
    return this.client.close();
  }
}

export function extractLatestRawTurnStatus(value: unknown, turnId?: string): RawTurnStatus | null {
  const thread = asRecord(asRecord(value)?.thread) ?? asRecord(value) ?? {};
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const candidates = turns
    .map((turn) => extractRawTurnStatus(turn))
    .filter((turn): turn is RawTurnStatus => Boolean(turn.turnId || turn.status || turn.error));
  const selected = turnId
    ? candidates.find((turn) => turn.turnId === turnId)
    : candidates.at(-1);
  return selected ?? null;
}

export function normalizeTurnStatus(
  turn: RawTurnStatus,
  waitingForApproval = false,
): CodexTurnStatus {
  const status = waitingForApproval && (!turn.status || turn.status === "inProgress")
    ? "waiting_for_approval"
    : turn.status === "completed"
      ? "completed"
      : turn.status === "failed" || turn.status === "interrupted"
        ? "failed"
        : "running";
  return {
    ...(turn.turnId ? { turnId: turn.turnId } : {}),
    status,
    ...(turn.error ? { error: turn.error } : {}),
  };
}

export function threadIsWaitingForApproval(value: unknown): boolean {
  const thread = asRecord(asRecord(value)?.thread) ?? asRecord(value);
  const status = asRecord(thread?.status);
  return status?.type === "active" &&
    Array.isArray(status.activeFlags) &&
    status.activeFlags.includes("waitingOnApproval");
}

interface RawTurnStatus {
  turnId?: string;
  status?: string;
  error?: string;
}

function extractRawTurnStatus(value: unknown): RawTurnStatus {
  const record = asRecord(asRecord(value)?.turn) ?? asRecord(value) ?? {};
  const errorRecord = asRecord(record.error);
  const turnId = stringValue(record.id);
  const status = stringValue(record.status);
  const error = stringValue(errorRecord?.message ?? record.errorMessage ?? record.message ?? record.error);
  return {
    ...(turnId ? { turnId } : {}),
    ...(status ? { status } : {}),
    ...(error ? { error: trimAndLimit(error, 1000) } : {}),
  };
}

function preferObservedTurn(
  persisted: RawTurnStatus | null,
  observed: CodexObservedTurn | undefined,
): RawTurnStatus | null {
  if (!observed) return persisted;
  if (!persisted) {
    return {
      turnId: observed.id,
      status: observed.status,
      error: observed.error,
    };
  }
  const observedIsTerminal = observed.status && observed.status !== "inProgress";
  const persistedIsTerminal = persisted.status && persisted.status !== "inProgress";
  if (observedIsTerminal || !persistedIsTerminal) {
    return {
      ...persisted,
      ...(observed.id ? { turnId: observed.id } : {}),
      ...(observed.status ? { status: observed.status } : {}),
      ...(observed.error ? { error: observed.error } : {}),
    };
  }
  return persisted;
}

function threadFromReadResponse(value: unknown): CodexThreadSummary | null {
  const record = asRecord(asRecord(value)?.thread) ?? asRecord(value);
  return toThreadSummary(record);
}

function toThreadSummary(value: unknown): CodexThreadSummary | null {
  const record = asRecord(value);
  const threadId = stringValue(record?.id ?? record?.threadId);
  if (!threadId) return null;
  return {
    threadId,
    cwd: stringValue(record?.cwd),
    name: trimAndLimit(stringValue(record?.name), 200) || undefined,
    preview: trimAndLimit(stringValue(record?.preview), 500) || undefined,
    updatedAt: timestampValue(record?.updatedAt ?? record?.updated_at),
  };
}

function toRecentTurn(value: unknown): CodexRecentTurn | null {
  const record = asRecord(value);
  if (!record) return null;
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
  const turnId = stringValue(record.id);
  const status = stringValue(record.status);
  return {
    ...(turnId ? { turnId } : {}),
    ...(status ? { status } : {}),
    user: trimAndLimit(userParts.join("\n\n")) || undefined,
    agent: trimAndLimit(agentParts.join("\n\n")) || undefined,
  };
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
