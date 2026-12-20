/**
 * Write the client-side config that connects an agent to `buoy mcp serve`.
 * Every target is a JSON file in the project; existing entries are kept.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type McpClient = "claude" | "cursor" | "codex" | "windsurf";
export const MCP_CLIENTS: McpClient[] = [
  "claude",
  "cursor",
  "codex",
  "windsurf",
];

const SERVER_ENTRY = {
  command: "npx",
  args: ["-y", "@buoy-design/cli", "mcp", "serve"],
};

const POST_HOOK_COMMAND = "npx -y @buoy-design/cli mcp hook";
const STOP_HOOK_COMMAND = `${POST_HOOK_COMMAND} --stop`;

const HOOK_ENTRY = {
  matcher: "Edit|Write|MultiEdit",
  hooks: [{ type: "command", command: POST_HOOK_COMMAND, timeout: 120 }],
};

/** Stop has no matcher. Exit 2 sends Claude back; --max-tries inside the hook stops a cloud loop. */
const STOP_HOOK_ENTRY = {
  hooks: [{ type: "command", command: STOP_HOOK_COMMAND, timeout: 120 }],
};

/**
 * Project-root paths (`/file` is relative to the settings file, not the filesystem).
 * Edit covers Write and NotebookEdit. Reading the config stays allowed.
 */
export const CLAUDE_CONFIG_DENY = [
  "Edit(/.buoy.yaml)",
  "Edit(/buoy.config.*)",
] as const;

function readJson(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    throw new Error(`${path} is not valid JSON; fix or remove it and retry`);
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

/** Merge Buoy into an `mcpServers` map without touching other servers. */
export function mergeMcpServers(
  existing: Record<string, unknown>,
): Record<string, unknown> {
  const servers = (
    existing.mcpServers && typeof existing.mcpServers === "object"
      ? existing.mcpServers
      : {}
  ) as Record<string, unknown>;
  return { ...existing, mcpServers: { ...servers, buoy: SERVER_ENTRY } };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

const BUOY_EXECUTABLE = /(^|\/)(buoy|ahoybuoy|@buoy-design\/cli)(@[^/]+)?$/;

/**
 * Arguments of each `buoy mcp hook` call in a hook entry, one list per call.
 * Reads shell words, so text that only mentions the command does not count.
 */
function buoyHookCalls(entry: unknown): string[][] {
  const hooks = asRecord(entry)?.hooks;
  if (!Array.isArray(hooks)) return [];
  const calls: string[][] = [];
  for (const hook of hooks) {
    const command = asRecord(hook)?.command;
    if (typeof command !== "string") continue;
    // Split on ; & | and newlines outside quotes, then into words.
    for (const part of command.match(/(?:"[^"]*"|'[^']*'|[^"';&|\n])+/g) ?? []) {
      const words = (part.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? []).map((word) => word.replace(/["']/g, ""));
      const at = words.findIndex((word, i) => BUOY_EXECUTABLE.test(word) && words[i + 1] === "mcp" && words[i + 2] === "hook");
      if (at >= 0) calls.push(words.slice(at + 3));
    }
  }
  return calls;
}

/** The PostToolUse form: a Buoy hook call without `--stop`. */
function isPostHook(entry: unknown): boolean {
  return buoyHookCalls(entry).some((args) => !args.includes("--stop"));
}

/** `--stop` may sit before or after other flags (`--cloud-only --stop`). */
function isStopHook(entry: unknown): boolean {
  return buoyHookCalls(entry).some((args) => args.includes("--stop"));
}

/** Append deny rules without dropping allow/ask or duplicating a rule that is already there. */
function mergeDeny(
  existing: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (existing.permissions === undefined)
    return { permissions: { deny: [...CLAUDE_CONFIG_DENY] } };
  const permissions = asRecord(existing.permissions);
  if (!permissions) return undefined;
  if (permissions.deny !== undefined && !Array.isArray(permissions.deny))
    return undefined;
  const deny = Array.isArray(permissions.deny) ? [...permissions.deny] : [];
  for (const rule of CLAUDE_CONFIG_DENY) {
    if (!deny.includes(rule)) deny.push(rule);
  }
  return { permissions: { ...permissions, deny } };
}

/**
 * Add the PostToolUse and Stop hooks, and deny edits to Buoy config, unless
 * they are already present. Every other settings key is left as it was.
 */
export function mergeClaudeHook(
  existing: Record<string, unknown>,
): Record<string, unknown> {
  const hooks = asRecord(existing.hooks) ?? {};
  const post = Array.isArray(hooks.PostToolUse) ? [...hooks.PostToolUse] : [];
  const postPresent = post.some((entry) => isPostHook(entry));
  const stop = Array.isArray(hooks.Stop) ? [...hooks.Stop] : [];
  const stopPresent = stop.some((entry) => isStopHook(entry));
  return {
    ...existing,
    hooks: {
      ...hooks,
      PostToolUse: postPresent ? post : [...post, HOOK_ENTRY],
      Stop: stopPresent ? stop : [...stop, STOP_HOOK_ENTRY],
    },
    ...mergeDeny(existing),
  };
}

export interface InstallResult {
  client: McpClient;
  files: string[];
}

export function installClient(
  client: McpClient,
  cwd: string,
  options: { hook?: boolean } = {},
): InstallResult {
  const files: string[] = [];
  const upsert = (
    relative: string,
    merge: (v: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const path = join(cwd, relative);
    writeJson(path, merge(readJson(path)));
    files.push(relative);
  };

  switch (client) {
    case "claude":
      upsert(".mcp.json", mergeMcpServers);
      if (options.hook !== false)
        upsert(".claude/settings.json", mergeClaudeHook);
      break;
    case "cursor":
      upsert(".cursor/mcp.json", mergeMcpServers);
      break;
    case "windsurf":
      upsert(".windsurf/mcp.json", mergeMcpServers);
      break;
    case "codex":
      upsert(".codex/mcp.json", mergeMcpServers);
      break;
  }
  return { client, files };
}
