import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isPathInside } from "./containment.js";

async function walkEntries(
  root: string,
  visit: (path: string, isSymlink: boolean, isDirectory: boolean) => Promise<boolean>,
): Promise<void> {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const path = join(current, entry.name);
      let info;
      try {
        info = await lstat(path);
      } catch {
        continue;
      }
      const descend = await visit(path, info.isSymbolicLink(), info.isDirectory());
      if (descend && info.isDirectory() && !info.isSymbolicLink()) {
        stack.push(path);
      }
    }
  }
}

/** Unlink every symlink in a clone without following directory symlinks. */
export async function stripAllSymlinks(root: string): Promise<number> {
  let removed = 0;
  await walkEntries(root, async (path, isSymlink) => {
    if (!isSymlink) return true;
    await unlink(path).catch(() => undefined);
    removed += 1;
    return false;
  });
  return removed;
}

/**
 * Unlink symlinks whose realpath escapes `projectRoot`. Internal symlinks stay.
 * Directory symlinks are never descended.
 */
export async function stripEscapingSymlinks(projectRoot: string): Promise<number> {
  let rootReal: string;
  try {
    rootReal = await realpath(projectRoot);
  } catch {
    return 0;
  }

  let removed = 0;
  await walkEntries(projectRoot, async (path, isSymlink) => {
    if (!isSymlink) return true;
    let escapes = true;
    try {
      const target = await realpath(path);
      escapes = !isPathInside(rootReal, target);
    } catch {
      escapes = true;
    }
    if (escapes) {
      await unlink(path).catch(() => undefined);
      removed += 1;
    }
    return false;
  });
  return removed;
}
