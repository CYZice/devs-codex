import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { ArtifactError } from "./artifact-error.js";
import { loadConfig } from "./config.js";
import type { IncomingArtifactAdapter } from "./incoming-artifacts.js";
import { putWorkspaceFile } from "./local-file-writeback.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { WorkspaceRegistry } from "./workspaces.js";

test("putWorkspaceFile creates nested binary files and preserves conflicts by default", async (t) => {
  const fixture = await createFixture(t);
  const firstBytes = Buffer.from("first\u0000binary", "utf8");
  const first = await putWorkspaceFile({
    adapters: [adapterFor(firstBytes)],
    workspaces: fixture.workspaces,
    workspaceId: fixture.workspaceId,
    file: { native: true },
    path: "artifacts/deck.pptx",
    maxFileBytes: 1024,
  });
  assert.equal(first.path, "artifacts/deck.pptx");
  assert.equal(first.size, firstBytes.length);
  assert.equal(first.overwritten, false);
  assert.equal((await readFile(join(fixture.project, first.path))).equals(firstBytes), true);

  await assert.rejects(
    putWorkspaceFile({
      adapters: [adapterFor(Buffer.from("replacement"))],
      workspaces: fixture.workspaces,
      workspaceId: fixture.workspaceId,
      file: { native: true },
      path: "artifacts/deck.pptx",
      maxFileBytes: 1024,
    }),
    (error: unknown) => error instanceof ArtifactError && error.code === "artifact_destination_exists",
  );
  assert.equal((await readFile(join(fixture.project, first.path))).equals(firstBytes), true);
});

test("putWorkspaceFile replaces an existing regular file only when overwrite is explicit", async (t) => {
  const fixture = await createFixture(t);
  const destination = join(fixture.project, "deck.pptx");
  await writeFile(destination, "old");
  const replacement = Buffer.from("new-pptx-bytes\u0000payload", "utf8");

  const result = await putWorkspaceFile({
    adapters: [adapterFor(replacement)],
    workspaces: fixture.workspaces,
    workspaceId: fixture.workspaceId,
    file: { native: true },
    path: "deck.pptx",
    overwrite: true,
    maxFileBytes: 1024,
  });

  assert.equal(result.overwritten, true);
  assert.equal((await readFile(destination)).equals(replacement), true);
  assert.deepEqual(
    (await readdir(fixture.project)).filter((name) => name.includes(".devspace-")),
    [],
  );
});

test("putWorkspaceFile rejects traversal and cleans up oversized partials", async (t) => {
  const fixture = await createFixture(t);

  await assert.rejects(
    putWorkspaceFile({
      adapters: [adapterFor(Buffer.from("outside"))],
      workspaces: fixture.workspaces,
      workspaceId: fixture.workspaceId,
      file: { native: true },
      path: "../outside.bin",
      maxFileBytes: 1024,
    }),
  );

  await assert.rejects(
    putWorkspaceFile({
      adapters: [adapterFor(Buffer.alloc(32, 7), undefined)],
      workspaces: fixture.workspaces,
      workspaceId: fixture.workspaceId,
      file: { native: true },
      path: "nested/too-large.bin",
      maxFileBytes: 8,
    }),
    (error: unknown) => error instanceof ArtifactError && error.code === "artifact_file_too_large",
  );
  assert.deepEqual(
    (await readdir(join(fixture.project, "nested"))).filter((name) => name.includes(".devspace-")),
    [],
  );
});

async function createFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "devspace-put-file-test-"));
  const project = join(root, "project");
  const agentDir = join(root, "agent");
  const stateDir = join(root, ".state");
  await mkdir(project, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  const config = loadConfig({
    DEVSPACE_CONFIG_DIR: join(root, ".config"),
    DEVSPACE_ALLOWED_ROOTS: root,
    DEVSPACE_WORKTREE_ROOT: join(root, ".worktrees"),
    DEVSPACE_AGENT_DIR: agentDir,
    DEVSPACE_WIDGETS: "off",
    DEVSPACE_TOOL_MODE: "codex",
    DEVSPACE_SUBAGENTS: "0",
    DEVSPACE_OAUTH_OWNER_TOKEN: "test-owner-token-that-is-long-enough",
    PORT: "1",
  });
  const store = new SqliteWorkspaceStore(stateDir);
  const workspaces = new WorkspaceRegistry(config, store);
  const opened = await workspaces.openWorkspace({ path: project });

  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    project,
    workspaces,
    workspaceId: opened.workspace.id,
  };
}

function adapterFor(bytes: Buffer, declaredSize: number | undefined = bytes.length): IncomingArtifactAdapter {
  return {
    id: "test-file",
    canHandle: () => true,
    async open() {
      return {
        name: "source.bin",
        ...(declaredSize === undefined ? {} : { size: declaredSize }),
        stream: Readable.from([bytes]),
      };
    },
  };
}
