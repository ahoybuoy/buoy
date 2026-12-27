import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { stripAllSymlinks } from "./symlinks.js";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRealpathInside } from "./containment.js";
import {
  assertSafeRef,
  InputValidationError,
  resolveSafeSubpath,
} from "./input.js";

export const GITHUB_HOST = "github.com";
export const CLONE_TIMEOUT_MS = 60_000;
export const MAX_CLONE_BYTES = 200 * 1024 * 1024;
export const CLONE_BLOB_LIMIT_BYTES = 20 * 1024 * 1024;
const CLONE_SIZE_POLL_MS = 400;

const OWNER_REPO = /^[A-Za-z0-9_.-]+$/;
const GIT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "USER",
  "LOGNAME",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "GIT_EXEC_PATH",
] as const;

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

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }
  return (
    ((parts[0]! << 24) >>> 0) +
    (parts[1]! << 16) +
    (parts[2]! << 8) +
    parts[3]!
  );
}

function ipv4InCidr(ip: string, base: string, bits: number): boolean {
  const value = ipv4ToInt(ip);
  const network = ipv4ToInt(base);
  if (value === null || network === null) return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (value & mask) === (network & mask);
}

function parseIpv4Mapped(ip: string): string | null {
  const dotted = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (dotted) return dotted[1]!;
  const hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1]!, 16);
  const lo = Number.parseInt(hex[2]!, 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function firstIpv6Hextet(ip: string): number | null {
  if (ip.startsWith("::")) return 0;
  const head = ip.split(":")[0];
  if (!head) return 0;
  const value = Number.parseInt(head, 16);
  return Number.isFinite(value) ? value : null;
}

function isPrivateIpv4(ip: string): boolean {
  return (
    ipv4InCidr(ip, "0.0.0.0", 8) ||
    ipv4InCidr(ip, "10.0.0.0", 8) ||
    ipv4InCidr(ip, "100.64.0.0", 10) ||
    ipv4InCidr(ip, "127.0.0.0", 8) ||
    ipv4InCidr(ip, "169.254.0.0", 16) ||
    ipv4InCidr(ip, "172.16.0.0", 12) ||
    ipv4InCidr(ip, "192.168.0.0", 16)
  );
}

function isPrivateIpv6(ip: string): boolean {
  if (ip === "::1" || ip === "::") return true;
  const first = firstIpv6Hextet(ip);
  if (first === null) return false;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = parseIpv4Mapped(normalized);
  if (mapped) return isPrivateIpv4(mapped);
  const family = isIP(normalized);
  if (family === 4) return isPrivateIpv4(normalized);
  if (family === 6) return isPrivateIpv6(normalized);
  return false;
}

/** Minimal env for git child processes. Never forwards Actor secrets. */
export function gitChildEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of GIT_ENV_ALLOWLIST) {
    const value = source[key];
    if (value) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_ASKPASS = "echo";
  env.GCM_INTERACTIVE = "never";
  return env;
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

export async function directorySize(root: string): Promise<number> {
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

export async function assertCloneSize(
  root: string,
  maxBytes: number = MAX_CLONE_BYTES,
): Promise<number> {
  const size = await directorySize(root);
  if (size > maxBytes) {
    throw new UnsafeRepositoryError(
      `Repository is larger than ${maxBytes} bytes after a shallow clone`,
    );
  }
  return size;
}

async function runGitClone(args: string[], cloneDir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", args, {
      env: gitChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    let settled = false;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };

    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error("git clone timed out"));
    }, CLONE_TIMEOUT_MS);

    const poll = setInterval(() => {
      void directorySize(cloneDir)
        .then((size) => {
          if (size > MAX_CLONE_BYTES) {
            child.kill("SIGKILL");
            finish(
              new Error(
                `Repository exceeded ${MAX_CLONE_BYTES} bytes during clone`,
              ),
            );
          }
        })
        .catch(() => undefined);
    }, CLONE_SIZE_POLL_MS);

    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
      if (stderr.length > 16_000) stderr = stderr.slice(-16_000);
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(stderr.trim() || `git clone exited with ${code}`));
    });
  });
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
    `--filter=blob:limit=${CLONE_BLOB_LIMIT_BYTES}`,
    "--config",
    "core.hooksPath=/dev/null",
    "--config",
    "protocol.file.allow=never",
  ];
  if (ref) args.push("--branch", ref);
  args.push("--", parsed.cloneUrl, cloneDir);

  try {
    try {
      await runGitClone(args, cloneDir);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new UnsafeRepositoryError(
        `Failed to clone ${parsed.htmlUrl}: ${message}`,
      );
    }

    await assertCloneSize(cloneDir);
    await stripAllSymlinks(cloneDir);

    let projectRoot: string;
    try {
      projectRoot = resolveSafeSubpath(cloneDir, options.subpath);
      await assertRealpathInside(cloneDir, projectRoot);
      const info = await stat(projectRoot);
      if (!info.isDirectory())
        throw new InputValidationError("subpath is not a directory");
    } catch (error) {
      throw error;
    }

    return { workDir, projectRoot, parsed, ref: ref ?? null };
  } catch (error) {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function cleanupClone(workDir: string | undefined): Promise<void> {
  if (!workDir) return;
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
}
