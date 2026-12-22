import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  assertSafeRef,
  InputValidationError,
  resolveSafeSubpath,
} from "./input.js";

const execFileAsync = promisify(execFile);

export const GITHUB_HOST = "github.com";
export const CLONE_TIMEOUT_MS = 60_000;
export const MAX_CLONE_BYTES = 200 * 1024 * 1024;

const OWNER_REPO = /^[A-Za-z0-9_.-]+$/;

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  cloneUrl: string;
  htmlUrl: string;
  refFromUrl?: string;
}

export class UnsafeRepositoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeRepositoryError";
  }
}

function isPrivateIp(ip: string): boolean {
  if (ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0") return true;
  if (
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    ip.startsWith("169.254.")
  )
    return true;
  const parts = ip.split(".").map(Number);
  if (
    parts.length === 4 &&
    parts[0] === 172 &&
    parts[1] !== undefined &&
    parts[1] >= 16 &&
    parts[1] <= 31
  )
    return true;
  const lower = ip.toLowerCase();
  if (
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80:")
  )
    return true;
  return false;
}

export function parseGitHubRepositoryUrl(raw: string): ParsedGitHubRepo {
  const trimmed = raw.trim();
  if (!trimmed) throw new UnsafeRepositoryError("repositoryUrl is required");
  if (/[\s\\]/.test(trimmed) || trimmed.includes("\0")) {
    throw new UnsafeRepositoryError(
      "repositoryUrl contains illegal characters",
    );
  }
  if (
    /^(file|git|ssh|http):/i.test(trimmed) ||
    trimmed.startsWith("git@") ||
    trimmed.startsWith("/")
  ) {
    throw new UnsafeRepositoryError(
      "Only https://github.com/<owner>/<repo> URLs are allowed",
    );
  }

  let url: URL;
  try {
    url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    throw new UnsafeRepositoryError("repositoryUrl is not a valid URL");
  }

  if (url.protocol !== "https:") {
    throw new UnsafeRepositoryError("Only HTTPS GitHub URLs are allowed");
  }
  if (url.username || url.password) {
    throw new UnsafeRepositoryError(
      "repositoryUrl must not include credentials",
    );
  }
  if (url.port && url.port !== "443") {
    throw new UnsafeRepositoryError("repositoryUrl must not use a custom port");
  }

  const host = url.hostname.toLowerCase();
  if (host !== GITHUB_HOST) {
    throw new UnsafeRepositoryError(
      "Only public github.com repositories are allowed",
    );
  }
  if (isIP(host)) {
    throw new UnsafeRepositoryError("Local or IP hosts are not allowed");
  }

  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    throw new UnsafeRepositoryError(
      "repositoryUrl must include owner and repository name",
    );
  }
  const owner = segments[0]!;
  const repo = segments[1]!.replace(/\.git$/i, "");
  if (
    !OWNER_REPO.test(owner) ||
    !OWNER_REPO.test(repo) ||
    owner === "." ||
    repo === "." ||
    owner.includes("..") ||
    repo.includes("..")
  ) {
    throw new UnsafeRepositoryError(
      "GitHub owner or repository name is invalid",
    );
  }

  let refFromUrl: string | undefined;
  if (segments[2] === "tree" || segments[2] === "blob") {
    refFromUrl = segments.slice(3).join("/");
    if (!refFromUrl)
      throw new UnsafeRepositoryError("GitHub tree URL is missing a ref");
  } else if (segments.length > 2) {
    throw new UnsafeRepositoryError(
      "repositoryUrl path must be /owner/repo or /owner/repo/tree/<ref>",
    );
  }

  return {
    owner,
    repo,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    htmlUrl: `https://github.com/${owner}/${repo}`,
    ...(refFromUrl ? { refFromUrl } : {}),
  };
}

export async function assertPublicGitHubHost(
  hostname: string = GITHUB_HOST,
): Promise<void> {
  if (hostname !== GITHUB_HOST) {
    throw new UnsafeRepositoryError("Refusing to resolve a non-GitHub host");
  }
  let records: Array<{ address: string }>;
  try {
    records = await lookup(hostname, { all: true });
  } catch {
    throw new UnsafeRepositoryError(`Could not resolve ${hostname}`);
  }
  if (records.length === 0)
    throw new UnsafeRepositoryError(`Could not resolve ${hostname}`);
  for (const record of records) {
    if (isPrivateIp(record.address)) {
      throw new UnsafeRepositoryError(
        `Refusing to clone: ${hostname} resolved to a private address`,
      );
    }
  }
}

async function directorySize(root: string): Promise<number> {
  const { readdir } = await import("node:fs/promises");
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await readdir(current, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (entry.isFile()) {
        const info = await stat(path).catch(() => null);
        total += info?.size ?? 0;
        if (total > MAX_CLONE_BYTES) return total;
      }
    }
  }
  return total;
}

export interface CloneResult {
  workDir: string;
  projectRoot: string;
  parsed: ParsedGitHubRepo;
  ref: string | null;
}

export async function clonePublicGitHubRepo(options: {
  repositoryUrl: string;
  ref?: string;
  subpath?: string;
}): Promise<CloneResult> {
  const parsed = parseGitHubRepositoryUrl(options.repositoryUrl);
  const ref = options.ref ?? parsed.refFromUrl;
  assertSafeRef(ref);
  await assertPublicGitHubHost();

  const workDir = await mkdtemp(join(tmpdir(), "buoy-apify-"));
  const cloneDir = join(workDir, "repo");
  const args = [
    "clone",
    "--depth",
    "1",
    "--single-branch",
    "--no-tags",
    "--config",
    "core.hooksPath=/dev/null",
    "--config",
    "protocol.file.allow=never",
  ];
  if (ref) args.push("--branch", ref);
  args.push("--", parsed.cloneUrl, cloneDir);

  try {
    await execFileAsync("git", args, {
      timeout: CLONE_TIMEOUT_MS,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ASKPASS: "echo",
        GCM_INTERACTIVE: "never",
      },
    });
  } catch (error) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    throw new UnsafeRepositoryError(
      `Failed to clone ${parsed.htmlUrl}: ${message}`,
    );
  }

  const size = await directorySize(cloneDir);
  if (size > MAX_CLONE_BYTES) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    throw new UnsafeRepositoryError(
      `Repository is larger than ${MAX_CLONE_BYTES} bytes after a shallow clone`,
    );
  }

  let projectRoot: string;
  try {
    projectRoot = resolveSafeSubpath(cloneDir, options.subpath);
    const info = await stat(projectRoot);
    if (!info.isDirectory())
      throw new InputValidationError("subpath is not a directory");
  } catch (error) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return { workDir, projectRoot, parsed, ref: ref ?? null };
}

export async function cleanupClone(workDir: string | undefined): Promise<void> {
  if (!workDir) return;
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
}
