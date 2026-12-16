import { once, on } from "node:events";
import { readFile } from "node:fs/promises";
import { uptime } from "node:os";
import * as z from "zod/v4";

const READ_TIMEOUT_MS = 10_000;
const CONTROL_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_CHARS = 16 * 1024 * 1024;
const UNAVAILABLE = "CODEX_DESKTOP_UNAVAILABLE";
const PROTOCOL_ERROR = "CODEX_DESKTOP_PROTOCOL_ERROR";

const endpointSchema = z.object({
  schema: z.literal(1),
  url: z.string().regex(/^ws:\/\/127\.0\.0\.1:[0-9]{1,5}$/).refine((url) => {
    const port = Number(url.slice(url.lastIndexOf(":") + 1));
    return port >= 1 && port <= 65535;
  }),
  bridgePid: z.number().int().positive(),
  codexPid: z.number().int().positive().optional(),
  startedAt: z.iso.datetime({ offset: true }),
});

const nativeThread = z.object({
  id: z.string().min(1),
  cwd: z.string().nullish(),
  name: z.string().nullish(),
  preview: z.string().nullish(),
  updatedAt: z.number().optional(),
  status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }).optional(),
});
const nativeTurnStatus = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
});
const nativeTurn = nativeTurnStatus.extend({
  itemsView: z.literal("full").optional(),
  items: z.array(z.object({ type: z.string(), text: z.unknown().optional(), content: z.unknown().optional() })),
});
const userContent = z.array(z.object({ type: z.string(), text: z.string().optional() }));
const responseEnvelope = z.object({
  id: z.unknown().optional(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number() }).optional(),
});

const mutationMethods = new Set<string>(["thread/start", "thread/resume", "turn/start", "turn/steer", "turn/interrupt"]);
type DesktopMethod = "initialize" | "thread/list" | "thread/loaded/list" | "thread/read" | "thread/turns/list"
  | "thread/start" | "thread/resume" | "turn/start" | "turn/steer" | "turn/interrupt";
type DesktopRequest = (method: DesktopMethod, params: Record<string, unknown>) => Promise<unknown>;

export const codexTurnStates = [
  "running", "waiting_approval", "waiting_user_input", "completed", "failed", "interrupted",
  "idle", "unknown", "interrupt_requested",
] as const;
type CodexTurnState = typeof codexTurnStates[number];
export interface CodexTurnResult {
  threadId: string;
  cwd?: string;
  turnId?: string;
  state: CodexTurnState;
}
type NativeThread = z.infer<typeof nativeThread>;
type NativeTurnStatus = z.infer<typeof nativeTurnStatus>;
type DispatchTarget =
  | { type: "new"; cwd: string }
  | { type: "thread"; threadId: string }
  | { type: "turn"; threadId: string; turnId: string };

export class CodexDesktopError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export class OrbisCodexThreads {
  constructor(private readonly endpointFile: string) {}

  listThreads({ limit, cwd, query }: { limit: number; cwd?: string; query?: string }) {
    return this.withDesktop(async (request) => {
      const catalog = z.object({ data: z.array(nativeThread), nextCursor: z.string().nullish() }).parse(
        await request("thread/list", {
          limit,
          sortKey: "updated_at",
          sortDirection: "desc",
          ...(cwd ? { cwd } : {}),
          // Search stored titles without scanning rollouts to repair metadata.
          ...(query ? { searchTerm: query, useStateDbOnly: true } : {}),
          modelProviders: [],
        }),
      );
      const hasMore = Boolean(catalog.nextCursor);
      if (catalog.data.length === 0) return { threads: [], hasMore };

      const loadedIds = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = z.object({
          data: z.array(z.string()),
          nextCursor: z.string().nullish(),
        }).parse(await request("thread/loaded/list", { limit: 100, ...(cursor ? { cursor } : {}) }));
        for (const id of page.data) loadedIds.add(id);
        cursor = page.nextCursor || undefined;
        if (cursor && cursors.has(cursor)) {
          throw new CodexDesktopError(PROTOCOL_ERROR, "Codex Desktop repeated a loaded-thread cursor.");
        }
        if (cursor) cursors.add(cursor);
      } while (cursor);

      const threads = catalog.data.map((thread) => ({
        ...threadSummary(thread),
        loadedInDesktop: loadedIds.has(thread.id),
      }));
      return { threads, hasMore };
    });
  }

  readThread(threadId: string, maxTurns: number) {
    return this.withDesktop(async (request) => {
      const thread = await readThreadMetadata(request, threadId);
      const page = z.object({ data: z.array(nativeTurn) }).parse(await request("thread/turns/list", {
        threadId,
        limit: maxTurns,
        sortDirection: "desc",
        itemsView: "full",
      }));
      const turns = page.data.flatMap((turn) => {
        const userMessages: string[] = [];
        const agentMessages: string[] = [];
        for (const item of turn.items) {
          if (item.type === "userMessage") {
            const parts = userContent.parse(item.content);
            const text = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n").trim();
            if (text) userMessages.push(text);
          } else if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
            agentMessages.push(item.text);
          }
        }
        if (userMessages.length === 0 && agentMessages.length === 0) return [];
        return [{
          turnId: turn.id,
          status: turn.status,
          userMessage: excerpt(userMessages.join("\n\n"), 4_000),
          agentMessage: excerpt(agentMessages.join("\n\n"), 4_000),
        }];
      }).reverse();
      return { cwd: thread.cwd ?? undefined, thread: threadSummary(thread), turns };
    });
  }

  turnStatus(threadId: string, turnId?: string) {
    return this.withDesktop(async (request) => {
      const thread = await readThreadMetadata(request, threadId);
      const turn = await readTurnMetadata(request, threadId, turnId);
      if (turnId && !turn) throw new CodexDesktopError("TURN_NOT_FOUND", "No such turn belongs to this Codex thread.");
      if (!turn && thread.status?.type === "active") {
        return { ...turnResult(thread), state: activeState(thread) };
      }
      return turnResult(thread, turn);
    });
  }

  dispatch(message: string, target: DispatchTarget, authorizeCwd: (cwd: string | null | undefined) => Promise<void>) {
    let createdId: string | undefined;
    return this.withDesktop(async (request) => {
      const input = [{ type: "text", text: message }];
      let thread: NativeThread;
      if (target.type === "new") {
        thread = z.object({ thread: nativeThread }).parse(await request("thread/start", { cwd: target.cwd })).thread;
        createdId = thread.id;
        await authorizeCwd(thread.cwd);
      } else {
        thread = await readThreadMetadata(request, target.threadId);
        await authorizeCwd(thread.cwd);
        if (target.type === "turn") {
          await requireActiveTurn(request, thread, target.turnId);
          const result = z.object({ turnId: z.literal(target.turnId) }).parse(await request("turn/steer", {
            threadId: thread.id, expectedTurnId: target.turnId, input,
          }));
          return { ...turnResult(thread), turnId: result.turnId, state: activeState(thread) };
        }
        if (thread.status?.type === "notLoaded") {
          const resumed = z.object({ thread: nativeThread }).parse(await request("thread/resume", {
            threadId: thread.id, excludeTurns: true,
          })).thread;
          if (resumed.id !== thread.id) throw new CodexDesktopError(PROTOCOL_ERROR, "Codex Desktop resumed a different thread.");
          thread = resumed;
          await authorizeCwd(thread.cwd);
        }
      }
      const { turn } = z.object({ turn: nativeTurnStatus }).parse(await request("turn/start", { threadId: thread.id, input }));
      return turnResult(thread, turn);
    }, CONTROL_TIMEOUT_MS).catch((error: unknown) => {
      if (createdId && error instanceof CodexDesktopError) {
        throw new CodexDesktopError(error.code, `Codex created thread ${createdId}. ${error.message}`);
      }
      throw error;
    });
  }

  interrupt(threadId: string, turnId: string) {
    return this.withDesktop(async (request) => {
      const thread = await readThreadMetadata(request, threadId);
      await requireActiveTurn(request, thread, turnId);
      z.object({}).parse(await request("turn/interrupt", { threadId, turnId }));
      return { ...turnResult(thread), turnId, state: "interrupt_requested" as const };
    }, CONTROL_TIMEOUT_MS);
  }

  // The wrapper owns the endpoint and can replace it when Desktop restarts. Re-read
  // it on each tool call and close only this client's connection.
  private async withDesktop<T>(run: (request: DesktopRequest) => Promise<T>, timeoutMs = READ_TIMEOUT_MS): Promise<T> {
    const url = await readDesktopEndpoint(this.endpointFile);
    const socket = new WebSocket(url);
    const disconnected = new AbortController();
    const unavailable = () => disconnected.abort(new CodexDesktopError(
      UNAVAILABLE, "Lost the Orbis connection to Codex Desktop. Retry after Desktop is connected.",
    ));
    socket.addEventListener("close", unavailable, { once: true });
    socket.addEventListener("error", unavailable, { once: true });
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([deadline, disconnected.signal]);
    let lastId = 0;
    let pendingMutation: DesktopMethod | undefined;
    try {
      await once(socket, "open", { signal });
      const request: DesktopRequest = async (method, params) => {
        const id = ++lastId;
        const messages = on(socket, "message", { signal });
        try {
          pendingMutation = mutationMethods.has(method) ? method : undefined;
          socket.send(JSON.stringify({ id, method, params }));
          for await (const [event] of messages) {
            const data = (event as MessageEvent).data;
            if (typeof data !== "string" || data.length > MAX_RESPONSE_CHARS) {
              throw new CodexDesktopError(PROTOCOL_ERROR, "Codex Desktop returned a non-text or oversized response. For thread history, try fewer turns.");
            }
            const frame = responseEnvelope.parse(JSON.parse(data));
            if (frame.id !== id || frame.method !== undefined) continue;
            if (frame.error) {
              pendingMutation = undefined;
              throw new CodexDesktopError(PROTOCOL_ERROR, `Codex Desktop rejected ${method} (RPC ${frame.error.code}).`);
            }
            return frame.result;
          }
          signal.throwIfAborted();
        } finally {
          await messages.return?.();
        }
      };
      await request("initialize", {
        clientInfo: { name: "devcodex_thread_reader", title: "DevCodex Thread Reader", version: "1" },
        capabilities: { experimentalApi: true },
      });
      socket.send(JSON.stringify({ method: "initialized" }));
      return await run(request);
    } catch (error) {
      if (pendingMutation && (!(error instanceof CodexDesktopError) || error.code === PROTOCOL_ERROR || error.code === UNAVAILABLE)) {
        throw new CodexDesktopError(
          "CODEX_DESKTOP_OUTCOME_UNKNOWN",
          `Codex Desktop did not confirm ${pendingMutation}. Check the Codex conversation or turn status before retrying.`,
        );
      }
      if (error instanceof CodexDesktopError) throw error;
      if (disconnected.signal.aborted) throw disconnected.signal.reason;
      if (deadline.aborted) {
        throw new CodexDesktopError(UNAVAILABLE, "Timed out waiting for Codex Desktop through Orbis.");
      }
      throw new CodexDesktopError(PROTOCOL_ERROR, "Codex Desktop returned an invalid thread response.");
    } finally {
      socket.close();
    }
  }
}

async function readThreadMetadata(request: DesktopRequest, threadId: string): Promise<NativeThread> {
  const { thread } = z.object({ thread: nativeThread }).parse(
    await request("thread/read", { threadId, includeTurns: false }),
  );
  if (thread.id !== threadId) throw new CodexDesktopError(PROTOCOL_ERROR, "Codex Desktop returned a different thread than requested.");
  return thread;
}

async function readTurnMetadata(request: DesktopRequest, threadId: string, turnId?: string) {
  const pageSchema = z.object({ data: z.array(nativeTurnStatus), nextCursor: z.string().nullish() });
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = pageSchema.parse(await request("thread/turns/list", {
      threadId, limit: turnId ? 100 : 1, sortDirection: "desc", itemsView: "notLoaded",
      ...(cursor ? { cursor } : {}),
    }));
    if (!turnId) return page.data[0];
    const match = page.data.find((turn) => turn.id === turnId);
    if (match) return match;
    cursor = page.nextCursor || undefined;
    if (cursor && seen.has(cursor)) throw new CodexDesktopError(PROTOCOL_ERROR, "Codex Desktop repeated a turn cursor.");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return undefined;
}

async function requireActiveTurn(request: DesktopRequest, thread: NativeThread, turnId: string) {
  const turn = thread.status?.type === "active" ? await readTurnMetadata(request, thread.id) : undefined;
  if (turn?.id !== turnId || turn.status !== "inProgress") {
    throw new CodexDesktopError("TURN_NOT_ACTIVE", "That turn is not the active turn of this Codex thread. Check its status before trying again.");
  }
}

function activeState(thread: NativeThread): CodexTurnState {
  if (thread.status?.activeFlags?.includes("waitingOnApproval")) return "waiting_approval";
  if (thread.status?.activeFlags?.includes("waitingOnUserInput")) return "waiting_user_input";
  return "running";
}

function turnResult(thread: NativeThread, turn?: NativeTurnStatus): CodexTurnResult {
  let state: CodexTurnState;
  switch (turn?.status) {
    case "inProgress": state = activeState(thread); break;
    case "completed":
    case "failed":
    case "interrupted": state = turn.status; break;
    default: state = !turn && ["idle", "notLoaded"].includes(thread.status?.type ?? "") ? "idle" : "unknown";
  }
  return { threadId: thread.id, cwd: thread.cwd ?? undefined, turnId: turn?.id, state };
}

async function readDesktopEndpoint(path: string): Promise<string> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CodexDesktopError(UNAVAILABLE, "Cannot read the Orbis Codex Desktop endpoint file. Check the Orbis state directory and its permissions.");
    }
    throw new CodexDesktopError(UNAVAILABLE, "No Orbis bridge to Codex Desktop was found. Open Codex Desktop through Orbis, then retry.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CodexDesktopError(UNAVAILABLE, "The Orbis Codex Desktop endpoint file is invalid.");
  }
  const endpoint = endpointSchema.safeParse(value);
  if (!endpoint.success) {
    throw new CodexDesktopError(UNAVAILABLE, "The Orbis Codex Desktop endpoint is not a supported local loopback endpoint.");
  }
  const { url, bridgePid, codexPid, startedAt } = endpoint.data;
  // Orbis allows a minute of skew when comparing its descriptor with the boot time.
  if (Date.parse(startedAt) < Date.now() - uptime() * 1_000 - 60_000 ||
      !processAlive(bridgePid) || (codexPid !== undefined && !processAlive(codexPid))) {
    throw new CodexDesktopError(UNAVAILABLE, "The Orbis Codex Desktop endpoint is no longer live. Wait for Orbis to reconnect to Desktop, then retry.");
  }
  return url;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function threadSummary(thread: z.infer<typeof nativeThread>) {
  return {
    threadId: thread.id,
    cwd: thread.cwd ?? undefined,
    name: excerpt(thread.name, 200),
    preview: excerpt(thread.preview, 500),
    updatedAt: thread.updatedAt === undefined ? undefined : thread.updatedAt * 1_000,
    status: thread.status?.type,
  };
}

function excerpt(value: string | null | undefined, maxChars: number): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}…`;
}
