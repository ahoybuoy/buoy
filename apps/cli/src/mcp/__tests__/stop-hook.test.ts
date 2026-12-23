import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HOOK_DRIFT_STDOUT,
  hookOutput,
  hookTriesPath,
  normalizeMaxTries,
  runStopHook,
  sessionIdFromHookPayload,
  type StopHookOptions,
} from "../hook.js";

const DRIFT = 'export const A = () => <div style={{ color: "#2563eb" }} />;\n';
const CLEAN =
  'export const A = () => <div style={{ color: "var(--brand)" }} />;\n';

function gitRepo(): { dir: string; git: (...args: string[]) => void } {
  const dir = mkdtempSync(join(tmpdir(), "buoy-stop-"));
  const git = (...args: string[]) => {
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  return { dir, git };
}

function seed(
  dir: string,
  git: (...args: string[]) => void,
  component = CLEAN,
): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "h", dependencies: { react: "18" } }),
  );
  writeFileSync(
    join(dir, "src", "tokens.css"),
    ":root { --brand: #2563eb; }\n",
  );
  writeFileSync(join(dir, "src", "main.tsx"), 'import "./tokens.css";\n');
  writeFileSync(join(dir, "src", "A.tsx"), component);
  git("add", ".");
  git("commit", "-q", "-m", "init");
}

function stop(
  dir: string,
  triesDir: string,
  stdin = "",
  options: StopHookOptions = {},
) {
  return runStopHook(dir, stdin, { maxTries: 3, triesDir, ...options });
}

describe("stop hook parsing", () => {
  it("reads session_id and falls back when stdin has none", () => {
    expect(
      sessionIdFromHookPayload(
        JSON.stringify({ session_id: "abc", hook_event_name: "Stop" }),
      ),
    ).toBe("abc");
    expect(
      sessionIdFromHookPayload(JSON.stringify({ session_id: "  " })),
    ).toBeNull();
    expect(sessionIdFromHookPayload("not json")).toBeNull();
    expect(sessionIdFromHookPayload("")).toBeNull();
    expect(normalizeMaxTries("3")).toBe(3);
    expect(normalizeMaxTries(2)).toBe(2);
    expect(normalizeMaxTries("0")).toBe(3);
    expect(normalizeMaxTries("nope")).toBe(3);
    expect(normalizeMaxTries(undefined)).toBe(3);
    const dir = mkdtempSync(join(tmpdir(), "buoy-tries-"));
    expect(hookTriesPath(null, "/repo", dir)).toBe(
      hookTriesPath(null, "/repo", dir),
    );
    expect(hookTriesPath("sess", "/repo", dir)).not.toBe(
      hookTriesPath(null, "/repo", dir),
    );
    expect(hookTriesPath(null, "/repo", dir)).not.toBe(
      hookTriesPath(null, "/other", dir),
    );
  });
});

describe("buoy mcp hook --stop", () => {
  it("checks staged, unstaged, and untracked UI files and prints stdout on exit 2", async () => {
    const { dir, git } = gitRepo();
    seed(dir, git);
    const triesDir = mkdtempSync(join(tmpdir(), "buoy-tries-"));
    writeFileSync(join(dir, "src", "A.tsx"), DRIFT);
    writeFileSync(join(dir, "src", "Staged.tsx"), DRIFT);
    git("add", "src/Staged.tsx");
    writeFileSync(join(dir, "src", "New.tsx"), DRIFT);
    writeFileSync(join(dir, "README.md"), "notes\n");
    const result = await stop(
      dir,
      triesDir,
      JSON.stringify({ session_id: "edit" }),
    );
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe(HOOK_DRIFT_STDOUT);
    expect(result.message).toContain("src/A.tsx");
    expect(result.message).toContain("src/Staged.tsx");
    expect(result.message).toContain("src/New.tsx");
    expect(result.message).toContain("var(--brand)");
    expect(result.message).not.toContain("README.md");
    const output = hookOutput(result);
    expect(output.stdout?.trim().length).toBeGreaterThan(0);
    expect(output.stderr).toContain("var(--brand)");
  }, 60_000);

  it("reports drift committed on the branch, and only on the changed lines", async () => {
    const { dir, git } = gitRepo();
    seed(dir, git);
    const triesDir = mkdtempSync(join(tmpdir(), "buoy-tries-"));
    writeFileSync(join(dir, "src", "A.tsx"), DRIFT);
    git("add", "src/A.tsx");
    git("commit", "-q", "-m", "old drift");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(
      join(dir, "src", "A.tsx"),
      `${DRIFT}export const B = () => <p style={{ color: "#2563eb" }} />;\n`,
    );
    git("add", "src/A.tsx");
    git("commit", "-q", "-m", "new drift");
    const result = await stop(dir, triesDir);
    expect(result.exitCode).toBe(2);
    expect(result.stdout?.trim().length).toBeGreaterThan(0);
    expect(result.message).toContain("src/A.tsx:2");
    expect(result.message).not.toContain("src/A.tsx:1");
  }, 60_000);

  it("exits 0 when nothing UI changed or the check passes", async () => {
    const { dir, git } = gitRepo();
    seed(dir, git);
    const triesDir = mkdtempSync(join(tmpdir(), "buoy-tries-"));
    expect(await stop(dir, triesDir)).toEqual({ exitCode: 0, message: null });
    writeFileSync(join(dir, "README.md"), "only docs\n");
    expect(await stop(dir, triesDir)).toEqual({ exitCode: 0, message: null });
    const outside = mkdtempSync(join(tmpdir(), "buoy-stop-nogit-"));
    writeFileSync(join(outside, "package.json"), JSON.stringify({ name: "h" }));
    writeFileSync(join(outside, "A.tsx"), DRIFT);
    expect(await stop(outside, triesDir)).toEqual({
      exitCode: 0,
      message: null,
    });
  }, 60_000);

  it("skips the check unless CLAUDE_CODE_REMOTE is exactly true", async () => {
    const broken = mkdtempSync(join(tmpdir(), "buoy-stop-cloud-"));
    writeFileSync(join(broken, ".buoy.yaml"), "drift:\n  failOn: sometimes\n");
    const triesDir = mkdtempSync(join(tmpdir(), "buoy-tries-"));
    for (const remote of [undefined, "", "false", "TRUE", "1"]) {
      const result = await runStopHook(broken, "", {
        cloudOnly: true,
        remote,
        maxTries: 1,
        triesDir,
      });
      expect(result).toEqual({ exitCode: 0, message: null });
    }

    const { dir, git } = gitRepo();
    seed(dir, git);
    writeFileSync(join(dir, "src", "A.tsx"), DRIFT);
    const stdin = JSON.stringify({ session_id: "cloud" });
    expect(
      await stop(dir, triesDir, stdin, {
        cloudOnly: true,
        remote: undefined,
        maxTries: 2,
      }),
    ).toEqual({ exitCode: 0, message: null });
    expect(existsSync(hookTriesPath("cloud", dir, triesDir))).toBe(false);
    const remote = await stop(dir, triesDir, stdin, {
      cloudOnly: true,
      remote: "true",
      maxTries: 2,
    });
    expect(remote.exitCode).toBe(2);
    expect(remote.stdout).toBe(HOOK_DRIFT_STDOUT);
  }, 60_000);

  it("stops blocking after max-tries, resets when the check passes, and keeps sessions apart", async () => {
    const { dir, git } = gitRepo();
    seed(dir, git);
    writeFileSync(join(dir, "src", "A.tsx"), DRIFT);
    const triesDir = mkdtempSync(join(tmpdir(), "buoy-tries-"));
    const stdinA = JSON.stringify({ session_id: "sess-a" });
    const stdinB = JSON.stringify({ session_id: "sess-b" });

    const first = await stop(dir, triesDir, stdinA, { maxTries: 2 });
    expect(first.exitCode).toBe(2);
    expect(first.stdout).toBe(HOOK_DRIFT_STDOUT);
    expect(first.message).toContain("var(--brand)");
    expect(
      JSON.parse(readFileSync(hookTriesPath("sess-a", dir, triesDir), "utf8")),
    ).toEqual({ count: 1 });

    const capped = await stop(dir, triesDir, stdinA, { maxTries: 2 });
    expect(capped.exitCode).toBe(0);
    expect(capped.message).toBeNull();
    const givenUp = JSON.parse(capped.stdout ?? "") as {
      systemMessage?: string;
    };
    expect(givenUp.systemMessage).toContain(
      "Buoy design drift check is still failing after 2 tries",
    );
    expect(capped.stdout).not.toBe(HOOK_DRIFT_STDOUT);
    expect(hookOutput(capped).exitCode).toBe(0);

    const other = await stop(dir, triesDir, stdinB, { maxTries: 2 });
    expect(other.exitCode).toBe(2);

    const missing = await stop(dir, triesDir, "", { maxTries: 2 });
    expect(missing.exitCode).toBe(2);
    const missingAgain = await stop(dir, triesDir, "not json", { maxTries: 2 });
    expect(missingAgain.exitCode).toBe(0);
    expect(JSON.parse(missingAgain.stdout ?? "").systemMessage).toContain(
      "after 2 tries",
    );

    writeFileSync(join(dir, "src", "A.tsx"), CLEAN);
    const passed = await stop(dir, triesDir, stdinA, { maxTries: 2 });
    expect(passed).toEqual({ exitCode: 0, message: null });
    expect(existsSync(hookTriesPath("sess-a", dir, triesDir))).toBe(false);

    writeFileSync(join(dir, "src", "A.tsx"), DRIFT);
    const retried = await stop(dir, triesDir, stdinA, { maxTries: 2 });
    expect(retried.exitCode).toBe(2);
    expect(retried.stdout).toBe(HOOK_DRIFT_STDOUT);
  }, 120_000);
});
