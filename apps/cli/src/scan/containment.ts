import { readFileSync, realpathSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export function isPathInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export function containedRealpathSync(
  projectRoot: string,
  filePath: string,
): string | null {
  try {
    const rootReal = realpathSync(projectRoot);
    const fileReal = realpathSync(filePath);
    return isPathInsideRoot(rootReal, fileReal) ? fileReal : null;
  } catch {
    return null;
  }
}

export function readContainedFileSync(
  projectRoot: string,
  filePath: string,
  encoding: BufferEncoding = "utf8",
): string | null {
  const real = containedRealpathSync(projectRoot, filePath);
  if (!real) return null;
  try {
    return readFileSync(real, encoding);
  } catch {
    return null;
  }
}

export async function containedRealpath(
  projectRoot: string,
  filePath: string,
): Promise<string | null> {
  try {
    const rootReal = await realpath(projectRoot);
    const fileReal = await realpath(filePath);
    return isPathInsideRoot(rootReal, fileReal) ? fileReal : null;
  } catch {
    return null;
  }
}

export async function readContainedFile(
  projectRoot: string,
  filePath: string,
  encoding: BufferEncoding = "utf8",
): Promise<string | null> {
  const real = await containedRealpath(projectRoot, filePath);
  if (!real) return null;
  try {
    return await readFile(real, encoding);
  } catch {
    return null;
  }
}
