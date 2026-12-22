import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathEscapeError";
  }
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "ENOENT"
  );
}

/**
 * Resolve `candidate` with realpath and require it to stay inside realpath(root).
 * Missing paths throw unless `allowMissing` is set (lexical result is returned).
 */
export function assertRealpathInsideSync(
  root: string,
  candidate: string,
  options?: { allowMissing?: boolean },
): string {
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch (error) {
    if (options?.allowMissing && isNotFound(error)) return resolve(candidate);
    throw new PathEscapeError("project root could not be resolved");
  }

  let candidateReal: string;
  try {
    candidateReal = realpathSync(candidate);
  } catch (error) {
    if (options?.allowMissing && isNotFound(error)) {
      const lexical = resolve(candidate);
      if (!isPathInside(resolve(root), lexical) && !isPathInside(rootReal, lexical)) {
        throw new PathEscapeError("path escapes the repository root");
      }
      return lexical;
    }
    throw new PathEscapeError("path is outside the repository or does not exist");
  }

  if (!isPathInside(rootReal, candidateReal)) {
    throw new PathEscapeError("path escapes the repository root");
  }
  return candidateReal;
}

export async function assertRealpathInside(
  root: string,
  candidate: string,
): Promise<string> {
  const rootReal = await realpath(root);
  let candidateReal: string;
  try {
    candidateReal = await realpath(candidate);
  } catch {
    throw new PathEscapeError("path is outside the repository or does not exist");
  }
  if (!isPathInside(rootReal, candidateReal)) {
    throw new PathEscapeError("path escapes the repository root");
  }
  return candidateReal;
}

export function isUnsafeGlobPattern(
  pattern: string,
  projectRoot: string,
): boolean {
  if (!pattern || pattern.includes("\0")) return true;
  const normalized = pattern.replace(/\\/g, "/");
  if (normalized.split("/").includes("..")) return true;
  if (
    isAbsolute(pattern) ||
    pattern.startsWith("\\\\") ||
    /^[A-Za-z]:[\\/]/.test(pattern)
  ) {
    const resolvedRoot = resolve(projectRoot);
    const resolvedPattern = resolve(pattern);
    return !isPathInside(resolvedRoot, resolvedPattern);
  }
  return false;
}
