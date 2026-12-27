/**
 * Which lines a change touches, from git's unified diff. The pre-commit check
 * and the agent hook report only these: editing one line of an old file should
 * not surface every literal already in it.
 */
import { execFileSync } from "node:child_process";
import { relative, resolve, sep } from "node:path";

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/**
 * Git wraps a path in quotes when it holds non-ASCII bytes, quotes, backslashes
 * or control characters, e.g. "b/caf\303\251.css". Octal escapes are UTF-8 bytes.
 */
function unquoteGitPath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path;
  const parts: Buffer[] = [];
  for (const [token, octal, escape] of path.slice(1, -1).matchAll(/\\([0-3][0-7]{2})|\\(.)|[^\\]+/g)) {
    if (octal) parts.push(Buffer.from([parseInt(octal, 8)]));
    else if (escape && escape in ESCAPES) parts.push(Buffer.from([ESCAPES[escape]!]));
    else parts.push(Buffer.from(token));
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Lines added or modified per file (new-side line numbers), from `git diff -U0` output. */
export function addedLinesFromDiff(diff: string): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  let current: Set<number> | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = unquoteGitPath(line.slice(4).trim());
      if (path === "/dev/null") { current = null; continue; }
      const rel = path.replace(/^b\//, "");
      current = result.get(rel) ?? new Set<number>();
      result.set(rel, current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = parseInt(hunk[1]!, 10);
      const count = hunk[2] === undefined ? 1 : parseInt(hunk[2], 10);
      for (let n = start; n < start + count; n++) current.add(n);
    }
  }
  return result;
}

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, timeout: 15000 }).toString();
  } catch {
    return null;
  }
}

// The parser expects a b/ prefix even when Git is configured to use
// mnemonic prefixes or no prefixes in human-readable diffs.
const diffOptions = ["-U0", "--no-color", "--no-ext-diff", "--relative", "--src-prefix=a/", "--dst-prefix=b/"];

/** Lines staged for commit, per repo-relative path. Null when this is not a git repository. */
export function stagedChangedLines(projectRoot: string): Map<string, Set<number>> | null {
  const diff = git(projectRoot, ["diff", "--cached", ...diffOptions]);
  return diff === null ? null : addedLinesFromDiff(diff);
}

/**
 * Lines of one file that differ from HEAD (staged or not). Null means "treat
 * every line as changed": a new or untracked file, or no git repository.
 */
export function fileChangedLines(projectRoot: string, file: string): Set<number> | null {
  // Git emits forward slashes and treats names like [id].tsx as patterns
  // unless both the diff and the tracked-file fallback request literal paths.
  const rel = relative(projectRoot, resolve(projectRoot, file)).split(sep).join("/");
  // A real hunk already proves the file is tracked and HEAD exists. Only
  // distinguish unchanged from untracked when the diff has no entry.
  const diff = git(projectRoot, ["--literal-pathspecs", "diff", "HEAD", ...diffOptions, "--", rel]);
  if (diff === null) return null;
  const lines = addedLinesFromDiff(diff).get(rel);
  if (lines) return lines;
  return git(projectRoot, ["--literal-pathspecs", "ls-files", "--error-unmatch", "--", rel]) === null ? null : new Set<number>();
}

function repoPath(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

/**
 * Commit the branch diverged from. Default-branch refs come before the
 * branch's own upstream: after `git push -u`, @{upstream} is origin/feature
 * and its merge-base with HEAD is HEAD, which would hide every commit on the branch.
 */
function branchPoint(projectRoot: string): string | null {
  const current = git(projectRoot, ["rev-parse", "--verify", "-q", "--symbolic-full-name", "HEAD"])?.trim();
  if (!current) return null;
  // Short names can resolve to a tag instead of the intended branch.
  const bases = [
    "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master",
    "refs/heads/main", "refs/heads/master",
  ].filter((base) => base !== current);
  for (const base of bases) {
    // A merge-base equal to HEAD is a real answer: the branch has no commits of its own.
    // Trying the next ref could pick a stale local main and report other people's drift.
    const mergeBase = git(projectRoot, ["merge-base", "HEAD", base])?.trim();
    if (mergeBase) return mergeBase;
  }
  // Consult upstream only if no default ref worked. Compare the exact branch
  // name so origin/releases/feature is not mistaken for a copy of feature.
  const upstream = git(projectRoot, ["rev-parse", "--symbolic-full-name", "@{upstream}"])?.trim();
  if (upstream && current.startsWith("refs/heads/")) {
    const branch = current.slice("refs/heads/".length);
    const upstreamBranch = git(projectRoot, ["config", "--get", `branch.${branch}.merge`])?.trim();
    if (upstreamBranch !== current) {
      return git(projectRoot, ["merge-base", "HEAD", upstream])?.trim() || "HEAD";
    }
  }
  return "HEAD";
}

function addDiff(changed: Map<string, Set<number> | null>, diff: string | null): void {
  if (!diff) return;
  for (const [file, lines] of addedLinesFromDiff(diff)) {
    const key = repoPath(file);
    const existing = changed.get(key);
    if (existing === null) continue;
    if (!existing) {
      changed.set(key, new Set(lines));
      continue;
    }
    for (const line of lines) existing.add(line);
  }
}

/**
 * Lines changed on this branch: commits since the base, plus staged, unstaged,
 * and untracked files. A null set means an untracked file (every line is new).
 * Null means this directory is not a git repository.
 */
export function branchChangedLines(projectRoot: string): Map<string, Set<number> | null> | null {
  if (git(projectRoot, ["rev-parse", "--is-inside-work-tree"]) === null) return null;
  const changed = new Map<string, Set<number> | null>();
  // Before the first commit there is no base, so compare with git's empty tree.
  const base = branchPoint(projectRoot) ?? git(projectRoot, ["hash-object", "-t", "tree", "--stdin"])?.trim();
  if (base) {
    // Working tree against the base, so line numbers match the files the hook reads.
    // A staged edit that is still in the worktree is included. Index-only coordinates are not:
    // the hook scans the worktree, not the index.
    addDiff(changed, git(projectRoot, ["diff", base, ...diffOptions]));
  }
  const untracked = git(projectRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untracked) {
    for (const file of untracked.split("\0")) {
      if (!file) continue;
      const key = repoPath(file);
      if (!changed.has(key)) changed.set(key, null);
    }
  }
  return changed;
}
