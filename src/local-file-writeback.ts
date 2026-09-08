import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rm,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, relative, sep } from "node:path";
import { ArtifactError } from "./artifact-error.js";
import {
  IncomingArtifactAdapterRegistry,
  type IncomingArtifactAdapter,
} from "./incoming-artifacts.js";
import { isPathInsideRoot } from "./roots.js";
import type { WorkspaceRegistry } from "./workspaces.js";

const PARTIAL_PREFIX = ".devspace-put-";
const BACKUP_PREFIX = ".devspace-backup-";

export interface PutWorkspaceFileResult {
  path: string;
  size: number;
  sha256: string;
  overwritten: boolean;
}

export async function putWorkspaceFile({
  adapters,
  workspaces,
  workspaceId,
  file,
  path,
  maxFileBytes,
  overwrite = false,
}: {
  adapters: readonly IncomingArtifactAdapter[];
  workspaces: WorkspaceRegistry;
  workspaceId: string;
  file: unknown;
  path: string;
  maxFileBytes: number;
  overwrite?: boolean;
}): Promise<PutWorkspaceFileResult> {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new ArtifactError(
      "artifact_limit_invalid",
      "Artifact file-size limit must be a positive integer.",
    );
  }

  const workspace = workspaces.getWorkspace(workspaceId);
  const destinationPath = workspaces.resolvePath(workspace, path);
  const normalizedRelativePath = normalizeDestinationRelativePath(
    relative(workspace.root, destinationPath),
  );
  const destinationName = basename(destinationPath);
  if (!destinationName || normalizedRelativePath === ".") {
    throw new ArtifactError(
      "artifact_destination_invalid",
      "Destination must name a file inside the selected workspace.",
    );
  }

  const destinationDirectory = dirname(destinationPath);
  const realWorkspaceRoot = await realpath(workspace.root);
  await ensureSafeDestinationDirectory(
    workspace.root,
    destinationDirectory,
    realWorkspaceRoot,
  );

  const destinationExisting = await safeLstat(destinationPath);
  if (destinationExisting) {
    if (destinationExisting.isSymbolicLink() || !destinationExisting.isFile()) {
      throw new ArtifactError(
        "artifact_destination_unsafe",
        "Destination must be a regular file path inside the workspace.",
      );
    }
    const realDestination = await realpath(destinationPath);
    if (!isPathInsideRoot(realDestination, realWorkspaceRoot)) {
      throw new ArtifactError(
        "artifact_destination_unsafe",
        "Destination resolves outside the workspace root.",
      );
    }
    if (!overwrite) {
      throw new ArtifactError(
        "artifact_destination_exists",
        "Destination already exists. Set overwrite=true only when the user explicitly asked to replace it.",
      );
    }
  }

  const registry = new IncomingArtifactAdapterRegistry(adapters);
  const opened = await registry.open(file);
  if (opened.size !== undefined && opened.size > maxFileBytes) {
    opened.stream.destroy();
    throw new ArtifactError(
      "artifact_file_too_large",
      "Native file exceeds the configured per-file limit.",
    );
  }

  const partialPath = `${destinationPath}.${PARTIAL_PREFIX}${randomUUID()}`;
  const backupPath = `${destinationPath}.${BACKUP_PREFIX}${randomUUID()}`;
  let partialHandle: FileHandle | undefined;
  let backupPublished = false;
  let destinationPublished = false;

  try {
    partialHandle = await open(
      partialPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );

    const hash = createHash("sha256");
    let size = 0;
    for await (const value of opened.stream) {
      const chunk = incomingStreamChunk(value);
      if (size + chunk.length > maxFileBytes) {
        throw new ArtifactError(
          "artifact_file_too_large",
          "Native file exceeds the configured per-file limit.",
        );
      }
      await writeAll(partialHandle, chunk, size);
      hash.update(chunk);
      size += chunk.length;
    }

    if (opened.size !== undefined && opened.size !== size) {
      throw new ArtifactError(
        "artifact_file_size_mismatch",
        "Native file metadata did not match the downloaded content.",
      );
    }

    await partialHandle.sync();
    await partialHandle.close();
    partialHandle = undefined;

    const partialEntry = await lstat(partialPath);
    if (partialEntry.isSymbolicLink() || !partialEntry.isFile() || partialEntry.size !== size) {
      throw new ArtifactError(
        "artifact_write_integrity_failed",
        "Temporary artifact could not be verified before publication.",
      );
    }

    await assertDestinationDirectoryStillSafe(
      destinationDirectory,
      realWorkspaceRoot,
    );

    if (destinationExisting) {
      await rename(destinationPath, backupPath);
      backupPublished = true;
      try {
        await rename(partialPath, destinationPath);
        destinationPublished = true;
      } catch (error) {
        await rename(backupPath, destinationPath).catch(() => undefined);
        backupPublished = false;
        throw error;
      }
    } else {
      try {
        await link(partialPath, destinationPath);
        destinationPublished = true;
        await unlink(partialPath);
      } catch (error) {
        if (isNodeError(error) && error.code === "EEXIST") {
          throw new ArtifactError(
            "artifact_destination_exists",
            "Destination appeared while the file was being saved. Retry with another path or explicitly request overwrite.",
          );
        }
        throw error;
      }
    }

    const publishedEntry = await lstat(destinationPath);
    if (publishedEntry.isSymbolicLink() || !publishedEntry.isFile() || publishedEntry.size !== size) {
      throw new ArtifactError(
        "artifact_destination_publish_failed",
        "Published artifact did not match the verified temporary file.",
      );
    }

    if (backupPublished) {
      await unlink(backupPath);
      backupPublished = false;
    }

    return {
      path: normalizedRelativePath,
      size,
      sha256: `sha256:${hash.digest("hex")}`,
      overwritten: Boolean(destinationExisting),
    };
  } catch (error) {
    opened.stream.destroy();
    if (destinationPublished && backupPublished) {
      await rm(destinationPath, { force: true }).catch(() => undefined);
      await rename(backupPath, destinationPath).catch(() => undefined);
      backupPublished = false;
    } else if (destinationPublished && !destinationExisting) {
      await rm(destinationPath, { force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    await partialHandle?.close().catch(() => undefined);
    await unlink(partialPath).catch(() => undefined);
    if (backupPublished) {
      await rename(backupPath, destinationPath).catch(() => undefined);
    }
  }
}

async function ensureSafeDestinationDirectory(
  workspaceRoot: string,
  destinationDirectory: string,
  realWorkspaceRoot: string,
): Promise<void> {
  const relativeDirectory = relative(workspaceRoot, destinationDirectory);
  const parts = relativeDirectory
    .split(/[\\/]+/u)
    .filter((part) => part.length > 0 && part !== ".");

  let current = workspaceRoot;
  for (const part of parts) {
    current = `${current}${sep}${part}`;
    const entry = await safeLstat(current);
    if (!entry) {
      await mkdir(current);
    } else if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new ArtifactError(
        "artifact_destination_parent_unsafe",
        "Destination parent must contain only real directories inside the workspace.",
      );
    }
    const resolved = await realpath(current);
    if (!isPathInsideRoot(resolved, realWorkspaceRoot)) {
      throw new ArtifactError(
        "artifact_destination_parent_unsafe",
        "Destination parent resolves outside the workspace root.",
      );
    }
  }

  await assertDestinationDirectoryStillSafe(destinationDirectory, realWorkspaceRoot);
}

async function assertDestinationDirectoryStillSafe(
  destinationDirectory: string,
  realWorkspaceRoot: string,
): Promise<void> {
  const entry = await lstat(destinationDirectory);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new ArtifactError(
      "artifact_destination_parent_unsafe",
      "Destination parent is no longer a real directory.",
    );
  }
  const resolved = await realpath(destinationDirectory);
  if (!isPathInsideRoot(resolved, realWorkspaceRoot)) {
    throw new ArtifactError(
      "artifact_destination_parent_unsafe",
      "Destination parent resolves outside the workspace root.",
    );
  }
}

function normalizeDestinationRelativePath(path: string): string {
  if (!path || path === "." || path.includes("\u0000")) {
    throw new ArtifactError(
      "artifact_destination_invalid",
      "Destination must be a non-empty relative file path inside the workspace.",
    );
  }
  return path.replace(/\\/gu, "/");
}

async function safeLstat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function incomingStreamChunk(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new ArtifactError(
    "artifact_stream_invalid",
    "Incoming file stream returned an unsupported chunk type.",
  );
}

async function writeAll(handle: FileHandle, chunk: Buffer, position: number): Promise<void> {
  let written = 0;
  while (written < chunk.length) {
    const result = await handle.write(
      chunk,
      written,
      chunk.length - written,
      position + written,
    );
    if (result.bytesWritten <= 0) {
      throw new ArtifactError(
        "artifact_write_failed",
        "Native file write made no forward progress.",
      );
    }
    written += result.bytesWritten;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string";
}
