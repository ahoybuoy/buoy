import { readFileSync, realpathSync } from "fs";
import { realpath, readFile } from "fs/promises";
import { isAbsolute, relative, resolve, sep } from "path";

export function isPathInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export function isUnsafeScanPattern(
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
    return !isPathInsideRoot(resolve(projectRoot), resolve(pattern));
  }
  return false;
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

export async function filterContainedFiles(
  projectRoot: string,
  files: string[],
): Promise<string[]> {
  const kept: string[] = [];
  for (const file of files) {
    const real = await containedRealpath(projectRoot, file);
    if (real) kept.push(real);
  }
  return kept;
}

export async function readContainedFile(
  projectRoot: string,
  filePath: string,
  encoding: BufferEncoding = "utf-8",
): Promise<string> {
  const real = await containedRealpath(projectRoot, filePath);
  if (!real) {
    throw new Error(`Refusing to read file outside project root: ${filePath}`);
  }
  return readFile(real, encoding);
}

export function readContainedFileSync(
  projectRoot: string,
  filePath: string,
  encoding: BufferEncoding = "utf-8",
): string {
  const real = containedRealpathSync(projectRoot, filePath);
  if (!real) {
    throw new Error(`Refusing to read file outside project root: ${filePath}`);
  }
  return readFileSync(real, encoding);
}
