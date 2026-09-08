import { basename, extname, relative, sep } from "node:path";
import { readFile, realpath, stat } from "node:fs/promises";
import { isPathInsideRoot } from "./roots.js";
import type { WorkspaceRegistry } from "./workspaces.js";

export const LOCAL_FILE_RESOURCE_TEMPLATE =
  "devcodex://workspace-file/{workspaceId}/{fileKey}";

export interface LocalWorkspaceFileDescriptor {
  workspaceId: string;
  path: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedAt: string;
  resourceUri: string;
  absolutePath: string;
}

export interface LocalWorkspaceFileContent extends LocalWorkspaceFileDescriptor {
  data: Buffer;
}

const MIME_TYPES = new Map<string, string>([
  [".bmp", "image/bmp"],
  [".csv", "text/csv"],
  [".doc", "application/msword"],
  [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".gif", "image/gif"],
  [".htm", "text/html"],
  [".html", "text/html"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".json", "application/json"],
  [".md", "text/markdown"],
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".ppt", "application/vnd.ms-powerpoint"],
  [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".svg", "image/svg+xml"],
  [".text", "text/plain"],
  [".txt", "text/plain"],
  [".webp", "image/webp"],
  [".xls", "application/vnd.ms-excel"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".xml", "application/xml"],
  [".yaml", "application/yaml"],
  [".yml", "application/yaml"],
  [".zip", "application/zip"],
]);

const INLINE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const COMPLEX_BINARY_MIME_TYPES = new Set([
  "application/msword",
  "application/pdf",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/zip",
]);

export function mimeTypeForPath(path: string): string {
  return MIME_TYPES.get(extname(path).toLowerCase()) ?? "application/octet-stream";
}

export function isInlineImageMimeType(mimeType: string): boolean {
  return INLINE_IMAGE_MIME_TYPES.has(mimeType);
}

export function isComplexBinaryMimeType(mimeType: string): boolean {
  return COMPLEX_BINARY_MIME_TYPES.has(mimeType);
}

export function localFileResourceUri(workspaceId: string, path: string): string {
  const fileKey = Buffer.from(normalizeWorkspaceRelativePath(path), "utf8").toString("base64url");
  return `devcodex://workspace-file/${encodeURIComponent(workspaceId)}/${fileKey}`;
}

export function localFilePathFromResourceKey(fileKey: string): string {
  if (!/^[A-Za-z0-9_-]+$/u.test(fileKey)) {
    throw new Error("Invalid workspace file resource key.");
  }
  const decoded = Buffer.from(fileKey, "base64url").toString("utf8");
  if (decoded.length === 0 || decoded.includes("\u0000")) {
    throw new Error("Invalid workspace file resource key.");
  }
  return normalizeWorkspaceRelativePath(decoded);
}

export async function describeLocalWorkspaceFile(
  workspaces: WorkspaceRegistry,
  workspaceId: string,
  path: string,
): Promise<LocalWorkspaceFileDescriptor> {
  const workspace = workspaces.getWorkspace(workspaceId);
  const absolutePath = workspaces.resolvePath(workspace, path);
  const [realRoot, realFile] = await Promise.all([
    realpath(workspace.root),
    realpath(absolutePath),
  ]);
  if (!isPathInsideRoot(realFile, realRoot)) {
    throw new Error(`Path resolves outside workspace root: ${path}`);
  }

  const fileStat = await stat(realFile);
  if (!fileStat.isFile()) {
    throw new Error(`Path is not a file: ${path}`);
  }

  const relativePath = normalizeWorkspaceRelativePath(relative(workspace.root, absolutePath));
  return {
    workspaceId: workspace.id,
    path: relativePath,
    name: basename(absolutePath),
    mimeType: mimeTypeForPath(absolutePath),
    size: fileStat.size,
    modifiedAt: fileStat.mtime.toISOString(),
    resourceUri: localFileResourceUri(workspace.id, relativePath),
    absolutePath: realFile,
  };
}

export async function readLocalWorkspaceFile(
  workspaces: WorkspaceRegistry,
  workspaceId: string,
  path: string,
  maxFileBytes: number,
): Promise<LocalWorkspaceFileContent> {
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new Error("Local file size limit must be a positive integer.");
  }
  const descriptor = await describeLocalWorkspaceFile(workspaces, workspaceId, path);
  if (descriptor.size > maxFileBytes) {
    throw new Error(
      `File is too large to transfer (${descriptor.size} bytes; limit ${maxFileBytes} bytes).`,
    );
  }
  const data = await readFile(descriptor.absolutePath);
  if (data.length !== descriptor.size) {
    throw new Error("File changed while it was being read. Retry the request.");
  }
  return { ...descriptor, data };
}

function normalizeWorkspaceRelativePath(path: string): string {
  const normalized = path.split(sep).join("/").replace(/\\/gu, "/");
  return normalized.replace(/^\.\//u, "");
}
