/**
 * Claude Code PostToolUse hook: after the agent edits a file, check that
 * file for drift and hand the issues back as feedback (exit code 2). Other
 * agents can call `buoy mcp hook --file <path>` the same way.
 *
 * `buoy mcp hook --stop` is the Stop hook: changed UI files on the branch
 * (committed, staged, unstaged, and untracked) are checked before Claude
 * finishes. Exit 2 sends it back. After `--max-tries` failures in the same
 * session the hook exits 0 with a systemMessage so a cloud session cannot
 * loop forever. `--cloud-only` skips the check unless CLAUDE_CODE_REMOTE is
 * "true".
 *
 * Cursor (`buoy mcp hook --cursor`): its postToolUse hook reads
 * `{"additional_context": ...}` from stdout, and exit code 2 there means
 * "block", so this mode always exits 0.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  checkDrift,
  loadProject,
  type DriftCheck,
  type DriftIssue,
  type ProjectContext,
} from "./project.js";
import {
  branchChangedLines,
  fileChangedLines,
} from "../services/changed-lines.js";
import { ConfigFileError } from "../config/loader.js";
import { formatVocabularyFix } from "@buoy-design/core";

const STYLE_FILE = /\.(tsx|jsx|vue|svelte|css|scss|html)$/;
/** Dependencies and build output: an agent may touch them, but they are not the repo's UI code. */
const NOT_SOURCE =
  /(^|\/)(node_modules|dist|\.next|\.nuxt|\.svelte-kit|\.output)\//;

/** Pull the edited path out of a Claude Code hook payload. */
export function filePathFromHookPayload(raw: string): string | null {
  try {
    const payload = JSON.parse(raw) as {
      tool_input?: { file_path?: string; path?: string };
      tool_response?: { filePath?: string };
    };
    return (
      payload.tool_input?.file_path ??
      payload.tool_input?.path ??
      payload.tool_response?.filePath ??
      null
    );
  } catch {
    return null;
  }
}

export interface CursorHookInput {
  /** Project root: the payload's cwd or first workspace root. Plugin hooks run from the plugin's own folder, so process.cwd() is not the project. */
  cwd: string | null;
  file: string | null;
}

/** Pull the project root and edited path out of a Cursor postToolUse (or afterFileEdit) payload. */
export function parseCursorHookPayload(raw: string): CursorHookInput {
  try {
    const payload = JSON.parse(raw) as {
      cwd?: string;
      workspace_roots?: string[];
      file_path?: string;
      tool_input?: Record<string, unknown>;
    };
    const input = payload.tool_input ?? {};
    const candidate = [
      input.file_path,
      input.path,
      input.target_file,
      input.filePath,
      payload.file_path,
    ].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const cwd = [payload.cwd, payload.workspace_roots?.[0]].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    return { cwd: cwd ?? null, file: candidate ?? null };
  } catch {
    return { cwd: null, file: null };
  }
}

/** Cursor's hook output: feedback goes in as context after the tool result; a clean file prints nothing. */
export function cursorHookOutput(result: HookResult): string | null {
  return result.message
    ? JSON.stringify({ additional_context: result.message })
    : null;
}

/**
 * Claude Code treats exit 2 with empty stdout as a missing script when stderr
 * contains "no such file" or "can't open". This line is never that phrase.
 */
export const HOOK_DRIFT_STDOUT = "Buoy found design drift";

export interface HookOutput {
  exitCode: 0 | 2;
  stdout: string | null;
  stderr: string | null;
}

function stdoutLine(value: string | null | undefined): string | null {
  if (!value) return null;
  const line = value
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ?? null;
}

/** What the hook prints. Exit 2 always has a non-empty stdout line. */
export function hookOutput(result: HookResult): HookOutput {
  if (result.exitCode === 2) {
    return {
      exitCode: 2,
      stdout: stdoutLine(result.stdout) ?? HOOK_DRIFT_STDOUT,
      stderr: result.message,
    };
  }
  return {
    exitCode: result.exitCode,
    stdout: stdoutLine(result.stdout),
    stderr: result.message,
  };
}

function writeLine(
  stream: {
    write: (chunk: string, encoding: BufferEncoding, cb: () => void) => boolean;
  },
  line: string,
): Promise<void> {
  return new Promise((done) => {
    stream.write(`${line}\n`, "utf8", () => done());
  });
}

/** Flush stdout and stderr before the process exits. A hook's pipe drops text that is still buffered. */
export async function emitHookResult(result: HookResult): Promise<void> {
  const output = hookOutput(result);
  if (output.stdout) await writeLine(process.stdout, output.stdout);
  if (output.stderr) await writeLine(process.stderr, output.stderr);
}

export function isStyleFile(path: string): boolean {
  return STYLE_FILE.test(path);
}

export function formatHookFeedback(file: string, check: DriftCheck): string {
  const lines = [
    `Buoy: ${check.summary.total} design drift issue${check.summary.total === 1 ? "" : "s"} in ${file}`,
  ];
  for (const issue of check.issues.slice(0, 15)) {
    const where = issue.line ? `:${issue.line}` : "";
    const token = issue.suggested ?? issue.tokenSuggestions?.[0];
    const current =
      typeof issue.current === "string" ? issue.current : undefined;
    const body =
      current && token
        ? formatVocabularyFix({ kind: issue.type, current, token })
        : token && !issue.message.includes(token)
          ? `${issue.message} → ${token}`
          : issue.message;
    lines.push(`- ${issue.file}${where} ${body}`);
  }
  if (check.issues.length > 15)
    lines.push(`- ... and ${check.issues.length - 15} more`);
  lines.push(
    check.summary.fixable > 0
      ? "Harmonize the literals to the tokens above, then continue."
      : "These values are off-token. Use the nearest token from list_design_tokens, or keep the value if it is a deliberate variation.",
  );
  return lines.join("\n");
}

/**
 * The one stderr line for a hook that could not run. A rejected .buoy.yaml
 * names the file and the problem, so a team whose config is refused learns
 * why their drift.ignore is not applied instead of the hook going quiet.
 */
export function hookErrorLine(error: unknown): string {
  if (error instanceof ConfigFileError) {
    return `Buoy hook skipped: invalid config ${error.configPath}: ${error.problem}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  const firstLine =
    message.split("\n").find((line) => line.trim().length > 0) ?? message;
  return `Buoy hook skipped: ${firstLine.trim()}`;
}

export interface HookResult {
  exitCode: 0 | 2;
  /** stderr. Exit 2 feeds this back to Claude as the reason it cannot finish yet. */
  message: string | null;
  /** stdout. Non-empty when exitCode is 2, and the systemMessage JSON when a Stop hook gives up. */
  stdout?: string | null;
}

export async function runHook(
  cwd: string,
  file: string | null,
): Promise<HookResult> {
  if (!file || !isStyleFile(file)) return { exitCode: 0, message: null };
  const project = await loadProject(cwd);
  // Relative paths come from the caller's directory, which may not be the project root.
  const absolute = isAbsolute(file) ? file : resolve(cwd, file);
  const inProject = relative(project.projectRoot, absolute);
  if (
    inProject.startsWith("..") ||
    isAbsolute(inProject) ||
    NOT_SOURCE.test(inProject.split("\\").join("/"))
  ) {
    return { exitCode: 0, message: null };
  }
  const full = await checkDrift(project, [absolute]);
  // Only what this edit changed: an agent touching one line of an old file
  // should not be sent after every literal already in it.
  const changed = fileChangedLines(project.projectRoot, absolute);
  const check = changed === null ? full : onlyLines(full, changed);
  if (check.summary.total === 0) return { exitCode: 0, message: null };
  // Name the file the way the issue lines do: Cursor sends absolute paths.
  return {
    exitCode: 2,
    message: formatHookFeedback(inProject.split("\\").join("/"), check),
    stdout: HOOK_DRIFT_STDOUT,
  };
}

/** The same check restricted to the given lines, with the summary recounted. */
export function onlyLines(check: DriftCheck, lines: Set<number>): DriftCheck {
  const issues = check.issues.filter(
    (issue) => issue.line !== undefined && lines.has(issue.line),
  );
  return {
    ...check,
    issues,
    summary: {
      total: issues.length,
      critical: issues.filter((i) => i.severity === "critical").length,
      warning: issues.filter((i) => i.severity === "warning").length,
      info: issues.filter((i) => i.severity === "info").length,
      fixable: issues.filter((i) => i.suggested || i.tokenSuggestions).length,
    },
  };
}

/** session_id from a Claude Code hook payload, or null when stdin has none. */
export function sessionIdFromHookPayload(raw: string): string | null {
  if (!raw.trim()) return null;
  try {
    const payload = JSON.parse(raw) as { session_id?: unknown };
    if (typeof payload.session_id !== "string") return null;
    const id = payload.session_id.trim();
    return id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** Values below 1 and anything that is not an integer fall back to 3. */
export function normalizeMaxTries(value: unknown): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : NaN;
  if (!Number.isSafeInteger(n) || n < 1) return 3;
  return n;
}

/** Per-session retry counter. A missing session id is keyed by the project root. */
export function hookTriesPath(
  sessionId: string | null,
  projectRoot: string,
  dir: string,
): string {
  const key = `${sessionId ?? ""}\0${projectRoot}`;
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return join(dir, "buoy-mcp-hook", `${hash}.json`);
}

function readHookTries(path: string): number {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      count?: unknown;
    };
    if (
      typeof parsed.count !== "number" ||
      !Number.isSafeInteger(parsed.count) ||
      parsed.count < 1
    )
      return 0;
    return parsed.count;
  } catch {
    return 0;
  }
}

function incrementHookTries(path: string): number {
  const next = readHookTries(path) + 1;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ count: next }));
  return next;
}

function clearHookTries(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already clear, or the directory was never created.
  }
}

function asCheck(issues: DriftIssue[]): DriftCheck {
  return {
    issues,
    summary: {
      total: issues.length,
      critical: issues.filter((issue) => issue.severity === "critical").length,
      warning: issues.filter((issue) => issue.severity === "warning").length,
      info: issues.filter((issue) => issue.severity === "info").length,
      fixable: issues.filter(
        (issue) => issue.suggested || issue.tokenSuggestions,
      ).length,
    },
    tokenCount: 0,
  };
}

function formatBranchFeedback(
  parts: Array<{ file: string; issues: DriftIssue[] }>,
): string {
  return parts
    .map((part) => formatHookFeedback(part.file, asCheck(part.issues)))
    .join("\n\n");
}

function stopGiveUpStdout(maxTries: number, issueCount: number): string {
  const issues = `${issueCount} design drift issue${issueCount === 1 ? "" : "s"}`;
  return JSON.stringify({
    systemMessage: `Buoy design drift check is still failing after ${maxTries} tries. ${issues} remain. Fix them in a later turn so this session does not loop.`,
  });
}

function repoPath(file: string): string {
  return file.replaceAll("\\", "/");
}

async function driftInChangedFiles(
  project: ProjectContext,
  changed: Map<string, Set<number> | null>,
): Promise<Array<{ file: string; issues: DriftIssue[] }>> {
  const selected: Array<{ file: string; lines: Set<number> | null }> = [];
  for (const [file, lines] of changed) {
    const rel = repoPath(file);
    if (!isStyleFile(rel) || NOT_SOURCE.test(rel)) continue;
    if (lines !== null && lines.size === 0) continue;
    selected.push({ file: rel, lines });
  }
  if (selected.length === 0) return [];
  const full = await checkDrift(
    project,
    selected.map((entry) => resolve(project.projectRoot, entry.file)),
  );
  const parts: Array<{ file: string; issues: DriftIssue[] }> = [];
  for (const entry of selected) {
    const mine = full.issues.filter(
      (issue) => repoPath(issue.file) === entry.file,
    );
    const issues =
      entry.lines === null
        ? mine
        : onlyLines({ ...full, issues: mine }, entry.lines).issues;
    if (issues.length > 0) parts.push({ file: entry.file, issues });
  }
  return parts;
}

export interface StopHookOptions {
  /** Exit 0 before any check unless `remote` is "true". */
  cloudOnly?: boolean;
  /** Failures allowed in this session before the hook stops blocking. Default 3. */
  maxTries?: number;
  /** `CLAUDE_CODE_REMOTE`. Anything other than "true" counts as a local session. */
  remote?: string;
  /** Directory for the retry counter. Defaults to os.tmpdir(). */
  triesDir?: string;
}

/**
 * Stop hook. A passing check clears the session counter. Drift under the
 * retry cap exits 2 with feedback on stderr and a short stdout line. At the
 * cap, stdout is `{"systemMessage": ...}` and the exit code is 0.
 */
export async function runStopHook(
  cwd: string,
  rawStdin: string,
  options: StopHookOptions = {},
): Promise<HookResult> {
  if (options.cloudOnly && options.remote !== "true")
    return { exitCode: 0, message: null };
  const maxTries = normalizeMaxTries(options.maxTries ?? 3);
  const sessionId = sessionIdFromHookPayload(rawStdin);
  const project = await loadProject(cwd);
  const triesPath = hookTriesPath(
    sessionId,
    project.projectRoot,
    options.triesDir ?? tmpdir(),
  );
  const changed = branchChangedLines(project.projectRoot);
  const parts = changed ? await driftInChangedFiles(project, changed) : [];
  if (parts.length === 0) {
    clearHookTries(triesPath);
    return { exitCode: 0, message: null };
  }
  const attempt = incrementHookTries(triesPath);
  const issueCount = parts.reduce(
    (total, part) => total + part.issues.length,
    0,
  );
  if (attempt >= maxTries) {
    return {
      exitCode: 0,
      message: null,
      stdout: stopGiveUpStdout(maxTries, issueCount),
    };
  }
  return {
    exitCode: 2,
    message: formatBranchFeedback(parts),
    stdout: HOOK_DRIFT_STDOUT,
  };
}
