import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export function expandHomePath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return resolve(homedir(), path.slice(2));
  }

  return path;
}

export function isPathInsideRoot(path: string, root: string): boolean {
  const resolvedPath = resolve(expandHomePath(path));
  const resolvedRoot = resolve(expandHomePath(root));
  const relationship = relative(resolvedRoot, resolvedPath);

  return (
    relationship === "" ||
    (!isAbsolute(relationship) &&
      !relationship.startsWith("..") &&
      relationship !== ".." &&
      !relationship.includes(`..${sep}`))
  );
}

export function assertAllowedPath(path: string, allowedRoots: string[]): string {
  const resolvedPath = resolve(expandHomePath(path));
  if (allowedRoots.some((root) => isPathInsideRoot(resolvedPath, root))) {
    return resolvedPath;
  }

  throw new AccessDeniedError(`Path is outside allowed roots: ${path}`);
}

export function isSamePath(path: string, otherPath: string): boolean {
  const resolvedPath = resolve(expandHomePath(path));
  const resolvedOtherPath = resolve(expandHomePath(otherPath));
  return process.platform === "win32"
    ? resolvedPath.toLowerCase() === resolvedOtherPath.toLowerCase()
    : resolvedPath === resolvedOtherPath;
}

export function assertAllowedPathOrExactRoot(
  path: string,
  allowedRoots: string[],
  exactRoots: readonly string[],
): string {
  const resolvedPath = resolve(expandHomePath(path));
  if (
    allowedRoots.some((root) => isPathInsideRoot(resolvedPath, root)) ||
    exactRoots.some((root) => isSamePath(resolvedPath, root))
  ) {
    return resolvedPath;
  }

  throw new AccessDeniedError(`Path is outside allowed roots and is not an exact trusted project root: ${path}`);
}

export function resolveAllowedPath(inputPath: string, cwd: string, allowedRoots: string[]): string {
  const absolutePath = resolve(cwd, inputPath);
  return assertAllowedPath(absolutePath, allowedRoots);
}
