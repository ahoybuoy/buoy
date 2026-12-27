import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUOY_DIR_GITIGNORE, ensureBuoyDirSync } from "@buoy-design/core";
import { ScanCache } from "@buoy-design/scanners";
import { saveRescueManifest } from "../../rescue/store.js";
import type { RescueManifest } from "../../rescue/types.js";
import { saveHistory } from "../scan-history.js";
import { ignoreListTip, saveIgnoreList } from "../../commands/ignore.js";

function repo(): { root: string; status: () => string } {
  const root = mkdtempSync(join(tmpdir(), "buoy-dir-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf-8" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  mkdirSync(join(root, "src/Lambgoat.Web/wwwroot/css"), { recursive: true });
  writeFileSync(join(root, "src/Lambgoat.Web/wwwroot/css/site.css"), ".a { color: #7c3aed; }\n");
  git("add", "-A");
  git("commit", "-q", "-m", "site");
  return { root, status: () => git("status", "--porcelain", "--untracked-files=all") };
}

function manifest(projectRoot: string): RescueManifest {
  return {
    version: 1, id: "run-1", projectRoot, projectName: "lambgoat-website",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), status: "planned",
    source: { branch: "main", head: null },
    before: { summary: { total: 0, critical: 0, warning: 0, info: 0 }, componentCount: 54, tokenCount: 29 },
    findings: [], safeFixes: [], appliedFixIds: [], backups: [],
  } as unknown as RescueManifest;
}

describe(".buoy/ working directory", () => {
  // One `buoy rescue plan` on Lambgoat left .buoy/rescue/ and
  // .buoy/scan-cache.json as untracked files in the team's repo.
  it("keeps the scan cache, history and rescue runs out of git status", async () => {
    const { root, status } = repo();
    await saveRescueManifest(manifest(root));
    const cache = new ScanCache(root);
    await cache.load();
    await cache.save();
    saveHistory(root, { timestamp: new Date().toISOString(), score: 40, tier: "OK", driftCount: 368, componentCount: 54 });
    expect(status()).toBe("");
    expect(readFileSync(join(root, ".buoy/.gitignore"), "utf-8")).toBe(BUOY_DIR_GITIGNORE);
  });

  it("leaves the team's ignore list for them to commit", async () => {
    const { root, status } = repo();
    await saveIgnoreList({ version: 1, createdAt: "", updatedAt: "", reason: "baseline", signals: [], summary: { total: 0, critical: 0, warning: 0, info: 0 } } as never, root);
    expect(status()).toBe("?? .buoy/ignore.json\n");
  });

  it("never overwrites a .gitignore the team wrote", () => {
    const { root } = repo();
    mkdirSync(join(root, ".buoy"));
    writeFileSync(join(root, ".buoy/.gitignore"), "*\n");
    ensureBuoyDirSync(root);
    expect(readFileSync(join(root, ".buoy/.gitignore"), "utf-8")).toBe("*\n");
  });
});

describe("the ignore-list tip says what git ignores", () => {
  // CodeRabbit on #51: a team's own .buoy/.gitignore is kept as it is, so
  // "Buoy's caches are already git-ignored" can be false.
  it("names the cache files a team's .buoy/.gitignore leaves out", () => {
    const { root } = repo();
    mkdirSync(join(root, ".buoy"), { recursive: true });
    writeFileSync(join(root, ".buoy/.gitignore"), "# ours\nhooks-local/\n");
    const tip = ignoreListTip(root);
    expect(tip).toMatch(/does not cover scan-cache\.json, history\.json, sync-queue\.json, graph\.json, rescue\//);
    expect(tip).not.toMatch(/are git-ignored/);
  });

  it("respects partial coverage and directory patterns in one check, even for tracked caches", () => {
    const { root } = repo();
    ensureBuoyDirSync(root);
    writeFileSync(join(root, ".buoy/graph.json"), "{}");
    execFileSync("git", ["add", "-f", ".buoy/graph.json"], { cwd: root });
    writeFileSync(join(root, ".buoy/.gitignore"), "*.json\n!history.json\n!sync-queue.json\nrescue/\n");
    expect(ignoreListTip(root)).toContain("does not cover history.json, sync-queue.json: add them");
  });

  it("says the caches are ignored when Buoy wrote the file, and nothing about git outside a repository", () => {
    const { root } = repo();
    ensureBuoyDirSync(root);
    expect(ignoreListTip(root)).toMatch(/caches in \.buoy\/ are git-ignored/);
    const plain = mkdtempSync(join(tmpdir(), "buoy-nogit-"));
    expect(ignoreListTip(plain)).toBe("Tip: commit .buoy/ignore.json to share it with your team.");
  });
});
