import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addedLinesFromDiff, branchChangedLines, fileChangedLines, stagedChangedLines } from "../changed-lines.js";
import { IntentJudge } from "../intent-judge.js";
import { runHook } from "../../mcp/hook.js";

function repo(): { dir: string; git: (...args: string[]) => void } {
  const dir = mkdtempSync(join(tmpdir(), "buoy-changed-"));
  const git = (...args: string[]) => { execFileSync("git", args, { cwd: dir, stdio: "ignore" }); };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  return { dir, git };
}

describe("addedLinesFromDiff", () => {
  it("reads new-side line ranges per file", () => {
    const diff = [
      "diff --git a/src/a.css b/src/a.css",
      "--- a/src/a.css",
      "+++ b/src/a.css",
      "@@ -3 +3 @@",
      "@@ -10,0 +11,2 @@",
      "@@ -20,2 +22,0 @@",
      "diff --git a/old.css b/old.css",
      "--- a/old.css",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
    ].join("\n");
    expect([...addedLinesFromDiff(diff).get("src/a.css")!]).toEqual([3, 11, 12]);
    expect(addedLinesFromDiff(diff).has("old.css")).toBe(false);
  });

  it("decodes paths git quotes: non-ASCII bytes, quotes and backslashes", () => {
    const diff = [
      '+++ "b/src/caf\\303\\251.css"',
      "@@ -1 +1 @@",
      '+++ "b/a\\"b\\\\c\\t.css"',
      "@@ -2 +2 @@",
    ].join("\n");
    expect([...addedLinesFromDiff(diff).keys()]).toEqual(["src/café.css", 'a"b\\c\t.css']);
  });
});

describe("changed lines in a real repository", () => {
  it("distinguishes an unchanged tracked file from an untracked file and an unborn HEAD", () => {
    const { dir, git } = repo();
    const path = join(dir, "one.css");
    writeFileSync(path, "a {}\n");
    git("add", "one.css");
    expect(fileChangedLines(dir, path)).toBeNull();
    git("commit", "-q", "-m", "init");
    expect(fileChangedLines(dir, path)).toEqual(new Set());
    git("rm", "-q", "--cached", "one.css");
    expect(fileChangedLines(dir, path)).toBeNull();
  });

  it("uses a differently named upstream when there is no default branch", () => {
    const { dir, git } = repo();
    git("branch", "-m", "feature");
    writeFileSync(join(dir, "a.css"), "a {}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("branch", "releases/feature");
    git("branch", "--set-upstream-to=releases/feature");
    writeFileSync(join(dir, "a.css"), "a {}\nb {}\n");
    git("commit", "-qam", "edit");
    expect(branchChangedLines(dir)?.get("a.css")).toEqual(new Set([2]));
  });

  it.each(["diff.mnemonicPrefix", "diff.noPrefix"])("keeps the file and line numbers with %s", (option) => {
    const { dir, git } = repo();
    git("config", option, "true");
    mkdirSync(join(dir, "b"));
    const path = join(dir, "b", "button.css");
    writeFileSync(path, "a {}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(path, "a {}\nb {}\n");
    git("add", ".");
    expect(fileChangedLines(dir, path)).toEqual(new Set([2]));
    expect(fileChangedLines(dir, "./b/button.css")).toEqual(new Set([2]));
    expect(stagedChangedLines(dir)?.get("b/button.css")).toEqual(new Set([2]));
    expect(branchChangedLines(dir)?.get("b/button.css")).toEqual(new Set([2]));
  });

  it("treats a bracketed route as a literal filename even when a matching tracked file exists", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), "a {}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(dir, "[a].css"), "b {}\n");
    expect(fileChangedLines(dir, "[a].css")).toBeNull();
  });

  it("does not let a tag named main hide a branch edit", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), "a {}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.css"), "a {}\nb {}\n");
    git("commit", "-qam", "edit");
    git("tag", "main");
    expect(branchChangedLines(dir)?.get("a.css")).toEqual(new Set([2]));
  });

  it("keeps the branch diff when HEAD is detached", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), "a {}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "--detach");
    writeFileSync(join(dir, "a.css"), "a {}\nb {}\n");
    git("commit", "-qam", "edit");
    expect(branchChangedLines(dir)?.get("a.css")).toEqual(new Set([2]));
  });

  it("finds staged hunks and unstaged edits against HEAD", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n  margin: 13px;\n}\n");
    expect([...fileChangedLines(dir, "a.css")!]).toEqual([3]);
    git("add", "a.css");
    expect([...stagedChangedLines(dir)!.get("a.css")!]).toEqual([3]);
    writeFileSync(join(dir, "new.css"), ".n { color: #222222; }\n");
    expect(fileChangedLines(dir, "new.css")).toBeNull(); // untracked: every line is new
  });

  it("finds changes in a file with a non-ASCII name", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "café.css"), ".a {\n  color: #111111;\n}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "café.css"), ".a {\n  color: #111111;\n  margin: 13px;\n}\n");
    expect([...fileChangedLines(dir, "café.css")!]).toEqual([3]);
    git("add", ".");
    expect([...stagedChangedLines(dir)!.get("café.css")!]).toEqual([3]);
    git("commit", "-q", "-m", "edit");
    expect([...branchChangedLines(dir)!.get("café.css")!]).toEqual([3]);
  });

  it("collects staged, unstaged, and untracked lines, and commits since the base branch", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    writeFileSync(join(dir, "kept.css"), ".k { color: #000000; }\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n  margin: 13px;\n}\n");
    writeFileSync(join(dir, "b.css"), ".b {\n  color: #222222;\n}\n");
    git("add", "b.css");
    writeFileSync(join(dir, "c.css"), ".c { color: #333333; }\n");
    const dirty = branchChangedLines(dir);
    expect(dirty).not.toBeNull();
    expect([...dirty!.get("a.css")!]).toEqual([3]);
    expect(dirty!.get("b.css")!.size).toBeGreaterThan(0);
    expect(dirty!.get("c.css")).toBeNull();
    expect(dirty!.has("kept.css")).toBe(false);

    git("checkout", "-q", "-b", "feature");
    git("add", "a.css");
    git("commit", "-q", "-m", "margin");
    const committed = branchChangedLines(dir);
    expect([...committed!.get("a.css")!]).toEqual([3]);
    expect(committed!.has("kept.css")).toBe(false);
    expect(committed!.has("c.css")).toBe(true);
  });

  it("returns null outside a git repository", () => {
    expect(branchChangedLines(mkdtempSync(join(tmpdir(), "buoy-not-git-")))).toBeNull();
  });

  it("keeps committed branch drift when the upstream is the feature branch itself", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n  margin: 13px;\n}\n");
    git("add", "a.css");
    git("commit", "-q", "-m", "margin");
    git("update-ref", "refs/remotes/origin/feature", "HEAD");
    git("update-ref", "refs/remotes/origin/main", "main");
    git("config", "branch.feature.remote", "origin");
    git("config", "branch.feature.merge", "refs/heads/feature");
    const changed = branchChangedLines(dir);
    expect([...changed!.get("a.css")!]).toEqual([3]);
  });

  it("includes staged files before the first commit", () => {
    const dir = mkdtempSync(join(tmpdir(), "buoy-unborn-"));
    const git = (...args: string[]) => { execFileSync("git", args, { cwd: dir, stdio: "ignore" }); };
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    git("add", "a.css");
    const changed = branchChangedLines(dir);
    expect(changed!.get("a.css")!.size).toBeGreaterThan(0);
  });

  it("includes unstaged lines added to a staged file before the first commit", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    git("add", "a.css");
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n  margin: 13px;\n}\n");
    expect([...branchChangedLines(dir)!.get("a.css")!]).toEqual([1, 2, 3, 4]);
  });

  it("uses an upstream that only ends in the branch's own name", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("remote", "add", "origin", "https://example.com/r.git");
    git("update-ref", "refs/remotes/origin/releases/feature", "HEAD");
    git("checkout", "-q", "-b", "feature");
    git("branch", "-q", "-D", "main");
    git("config", "branch.feature.remote", "origin");
    git("config", "branch.feature.merge", "refs/heads/releases/feature");
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n  margin: 13px;\n}\n");
    git("commit", "-q", "-a", "-m", "margin");
    expect([...branchChangedLines(dir)!.get("a.css")!]).toEqual([3]);
  });

  it("ignores default-branch commits when local main is behind origin/main", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feature");
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n  margin: 13px;\n}\n");
    git("commit", "-q", "-a", "-m", "someone else's change on main");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(branchChangedLines(dir)!.size).toBe(0);
  });

  it("does not treat index-only line numbers as working-tree lines", () => {
    const { dir, git } = repo();
    writeFileSync(join(dir, "a.css"), ".a {\n  color: #111111;\n}\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(dir, "a.css"), "/* note */\n.a {\n  color: #111111;\n}\n");
    git("add", "a.css");
    git("restore", "--source=HEAD", "--worktree", "--", "a.css");
    const changed = branchChangedLines(dir);
    expect(changed!.has("a.css")).toBe(false);
  });

  it("judge scope skips values outside the changed lines without noting them", () => {
    const judge = new IntentJudge("/r", { history: false, scope: new Map([["a.css", new Set([3])]]) });
    expect(judge.skip("a.css", 2, { property: "color", value: "#111111" }, [".a {", "  color: #111111;", "  margin: 13px;"])).toBe(true);
    expect(judge.skip("a.css", 3, { property: "margin", value: "13px" }, [".a {", "  color: #111111;", "  margin: 13px;"])).toBe(false);
    expect(judge.noted).toEqual([]);
  });

  it("the agent hook reports only what the edit added", async () => {
    const { dir, git } = repo();
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "h", dependencies: { react: "18" } }));
    writeFileSync(join(dir, "src", "tokens.css"), ":root { --brand: #2563eb; }\n");
    writeFileSync(join(dir, "src", "Old.tsx"), "export const Old = () => <div style={{ color: '#2563eb' }} />;\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    writeFileSync(join(dir, "src", "Old.tsx"),
      "export const Old = () => <div style={{ color: '#2563eb' }} />;\nexport const New = () => <p style={{ color: '#2563eb' }} />;\n");
    const result = await runHook(dir, "src/Old.tsx");
    expect(result.exitCode).toBe(2);
    expect(result.message).toContain("1 design drift issue");
    expect(result.message).toContain("src/Old.tsx:2");
    expect(result.message).not.toContain("src/Old.tsx:1 ");
  }, 60_000);
});
