import { CodexMobileAgentDriver } from "../dist/local-agent-codex-mobile.js";
import { writeFile } from "node:fs/promises";

const output = process.argv[2];
const requests = [];
const observedFetch = async (url, init) => {
  const startedAt = performance.now();
  const response = await fetch(url, init);
  requests.push({ path: new URL(url).pathname, method: init?.body ? JSON.parse(String(init.body)).method : init?.method ?? "GET", ms: Math.round(performance.now() - startedAt), status: response.status,
    ...(!response.ok ? { failure: await response.clone().text() } : {}),
  });
  return response;
};
const context = { agentId: "shared-runtime-verification", provider: "codex", workspaceRoot: process.cwd() };
const driver = new CodexMobileAgentDriver(process.env, observedFetch);
const runtime = (await driver.createRuntime(context)).value;
let threadId;
const startedAt = performance.now();
try {
  const result = await runtime.run({
    prompt: "Reply with exactly DEVSPACE_SHARED_RUNTIME_OK. Do not use tools.",
    workspaceRoot: process.cwd(), writeMode: "read_only",
  }, { onSessionId: (id) => { threadId = id; } });
  const report = { ok: result.isOk(), threadId, durationMs: Math.round(performance.now() - startedAt), requests,
    ...(result.isOk() ? { response: result.value.finalResponse } : { code: result.error.code, error: result.error.message }) };
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (result.isErr() || result.value.finalResponse !== "DEVSPACE_SHARED_RUNTIME_OK") process.exitCode = 1;
} finally {
  await runtime.close();
  if (threadId) {
    const response = await fetch(new URL("/codex-api/rpc", process.env.DEVSPACE_CODEX_MOBILE_URL ?? "http://127.0.0.1:5900"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "thread/archive", params: { threadId } }),
      signal: AbortSignal.timeout(30_000),
    });
    console.log(`Verification thread archive: HTTP ${response.status}`);
  }
}
