/**
 * Buoy's per-project working directory, `.buoy/`.
 *
 * Some of what goes in it is the team's: the drift ignore list and a shared
 * pre-commit hook. The rest is this machine's: the scan cache, score history,
 * rescue runs, the cloud sync queue and the component graph. One
 * `buoy rescue plan` on Lambgoat left .buoy/rescue/ and .buoy/scan-cache.json
 * as untracked files. Every writer creates the directory through here, which
 * leaves a `.buoy/.gitignore` for the machine's files (and for itself), so
 * `git status` stays clean and the team's files are still the team's call.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const BUOY_DIR = ".buoy";

/** What Buoy writes into `.buoy/` for this machine only. */
export const BUOY_LOCAL_FILES = ["scan-cache.json", "history.json", "sync-queue.json", "graph.json", "rescue/"];

export const BUOY_DIR_GITIGNORE = [
  "# Written by Buoy: caches and working files for this machine stay out of git.",
  "# ignore.json and hooks/ are your team's; commit them if you use them.",
  ".gitignore",
  ...BUOY_LOCAL_FILES,
  "",
].join("\n");

/** Create `.buoy/` (and its .gitignore, unless one is there). Returns the directory. */
export function ensureBuoyDirSync(projectRoot: string): string {
  const dir = join(projectRoot, BUOY_DIR);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) {
    try {
      writeFileSync(ignore, BUOY_DIR_GITIGNORE, { flag: "wx" });
    } catch {
      // Another process wrote it first, or the directory is read-only: the
      // file is a courtesy, never a reason to fail a scan.
    }
  }
  return dir;
}

export async function ensureBuoyDir(projectRoot: string): Promise<string> {
  const dir = join(projectRoot, BUOY_DIR);
  await mkdir(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) {
    try {
      await writeFile(ignore, BUOY_DIR_GITIGNORE, { flag: "wx" });
    } catch {
      // See ensureBuoyDirSync.
    }
  }
  return dir;
}
