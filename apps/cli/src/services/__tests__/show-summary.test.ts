import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DesignToken } from "@buoy-design/core";
import { checkStylesheets, stylesheetIssuesToDrifts } from "../stylesheet-drift.js";
import { formatShowSummary, newColorsThisWeek, valueKind } from "../show-summary.js";

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const token = (name: string, value: DesignToken["value"], category: DesignToken["category"]): DesignToken =>
  ({
    id: name, name, category, value, source: { type: "css", path: "src/Lambgoat.Web/wwwroot/css/tokens.css" },
    aliases: [], usedBy: [], metadata: {}, scannedAt: new Date(),
  }) as DesignToken;

const TOKENS = [
  token("--color-text-inverse", { type: "color", hex: "#ffffff" }, "color"),
  token("--space-md", { type: "spacing", value: 16, unit: "px" }, "spacing"),
  token("--space-sm", { type: "spacing", value: 8, unit: "px" }, "spacing"),
];

// Cut from Lambgoat's homepage redesign.
const HOME_REDESIGN_CSS = [
  ".homepage-news .home-title { font-size: 19px; font-weight: 800; line-height: 1.1; margin: 0 0 12px; }",
  ".homepage-leads, .homepage-news-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }",
  ".homepage-lead a:hover, .homepage-news-row:hover { color: #d77d00; }",
  ".homepage-lead-image { position: relative; overflow: hidden; background: #292929; border-radius: 3px; }",
  ".homepage-image-date, .homepage-new-music { position: absolute; bottom: 0; padding: 5px 8px; color: #fff; background: rgba(0,0,0,.82); font-size: 11px; font-weight: 700; }",
  ".homepage-new-music { top: 0; bottom: auto; right: 0; color: #ffbf00; }",
  ".homepage-news-row { min-height: 32px; display: flex; gap: 8px; border-bottom: 1px solid #dedede; padding: 6px 0; font-size: 14px; font-weight: 700; }",
  ".homepage-game-play { padding: 3px 10px; border: 1px solid #999; border-radius: 3px; background: #eee; color: #111; font-size: 11px; font-weight: 700; }",
].join("\n") + "\n";
const INDEX_CSHTML =
  '                    {<div class="home-photo-overlay" style="top: 0; right: 0; bottom: unset !important; border-bottom-left-radius: 12px; color:#FFBF00">New Music</div>}\n';

async function redesign(root: string) {
  write(root, "src/Lambgoat.Web/wwwroot/css/home-redesign.css", HOME_REDESIGN_CSS);
  return stylesheetIssuesToDrifts(await checkStylesheets(root, TOKENS), root);
}

describe("unloaded token files in the summary", () => {
  it("names the first three and counts the rest, so the summary stays short", () => {
    // CodeRabbit on #51: 30 unloaded files printed 30 warnings.
    const unloadedTokenFiles = Array.from({ length: 30 }, (_, i) => ({ path: `themes/theme-${String(i).padStart(2, "0")}.css`, tokens: 4, named: false }));
    const lines = formatShowSummary({
      projectName: "themes", configured: true, componentCount: 0, frameworks: [], tokens: TOKENS,
      unloadedTokenFiles, drifts: [], health: { score: null, tier: "", suggestions: [] },
    });
    const warnings = lines.filter((l) => l.startsWith("!"));
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toContain("themes/theme-00.css");
    expect(warnings[2]).toContain("themes/theme-02.css");
    expect(warnings[3]).toBe("! 27 more token files nothing uses (buoy show all --json lists them)");
  });
});

describe("valueKind", () => {
  it("sorts values by what they set", () => {
    expect(valueKind({ label: "colour", value: "#fff" })).toBe("color");
    expect(valueKind({ label: "bg-[#fdfae6]", value: "#fdfae6" })).toBe("color");
    expect(valueKind({ label: "font size", value: "19px" })).toBe("fontSize");
    expect(valueKind({ label: "fontSize", value: "14px" })).toBe("fontSize");
    expect(valueKind({ label: "text-[13px]", value: "13px" })).toBe("fontSize");
    expect(valueKind({ label: "spacing", value: "16px" })).toBe("spacing");
    expect(valueKind({ label: "paddingTop", value: "8px" })).toBe("spacing");
    expect(valueKind({ label: "md:hover:px-[13px]", value: "13px" })).toBe("spacing");
    expect(valueKind({ label: "font weight", value: "800" })).toBe("other");
    expect(valueKind({ label: "radius", value: "3px" })).toBe("other");
  });
});

describe("show all on a terminal (Lambgoat)", () => {
  it("fits the facts on one screen instead of printing the JSON", async () => {
    const root = mkdtempSync(join(tmpdir(), "buoy-show-summary-"));
    const drifts = await redesign(root);
    const lines = formatShowSummary({
      projectName: "lambgoat-website",
      configured: false,
      componentCount: 54,
      frameworks: ["razor"],
      tokens: TOKENS,
      unloadedTokenFiles: [{ path: "src/Lambgoat.Web/design-tokens.css", tokens: 46, named: false }],
      drifts,
      health: { score: 40, tier: "OK", suggestions: ["368 hardcoded values across your components — high density."] },
      newThisWeek: { since: "2026-11-28", colors: ["#d77d00", "#292929"] },
    });
    expect(lines).toEqual([
      "lambgoat-website (zero-config) · razor",
      "54 components · 3 tokens · 18 hardcoded values in 1 file · health 40/100 (OK)",
      "",
      "Colors      9 values, 9 distinct       #d77d00 ×1, #292929 ×1, #fff ×1",
      "Font sizes  4 values, 3 distinct       11px ×2, 19px ×1, 14px ×1",
      "Spacing     2 values, 2 distinct       16px ×1, 8px ×1",
      "Other       3 values, 2 distinct       3px ×2, 800 ×1",
      "",
      "3 of the 18 hardcoded values already have a token with the exact value.",
      "! src/Lambgoat.Web/design-tokens.css: 46 tokens, none used anywhere (no page loads this file and no code uses a name only it defines)",
      "",
      "Most hardcoded values",
      "  src/Lambgoat.Web/wwwroot/css/home-redesign.css  18",
      "",
      // Was "no commit before 2026-11-28 used", which claims more than one
      // snapshot shows: a colour dropped earlier and brought back is listed
      // too (CodeRabbit on #51). Then "the code did not use on 2026-11-28",
      // which did not say which code that day (CodeRabbit on #52).
      "New this week: 2 colors not in the last commit before 2026-11-28: #d77d00, #292929",
      "",
      "Next: 368 hardcoded values across your components — high density.",
      "",
      "Full data for agents and scripts: buoy show all --json",
    ]);
  });

  it("names the colors the code did not use a week ago", async () => {
    const root = mkdtempSync(join(tmpdir(), "buoy-show-week-"));
    const git = (env: Record<string, string>, ...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "ignore", env: { ...process.env, ...env } });
    git({}, "init", "-q");
    git({}, "config", "user.email", "t@example.com");
    git({}, "config", "user.name", "t");
    write(root, "src/Lambgoat.Web/Views/Home/Index.cshtml", INDEX_CSHTML);
    git({}, "add", "-A");
    const old = { GIT_AUTHOR_DATE: "2026-11-20T12:00:00Z", GIT_COMMITTER_DATE: "2026-11-20T12:00:00Z" };
    git(old, "commit", "-q", "-m", "homepage");
    const drifts = await redesign(root);
    git({}, "add", "-A");
    git({ GIT_AUTHOR_DATE: "2026-12-03T12:00:00Z", GIT_COMMITTER_DATE: "2026-12-03T12:00:00Z" }, "commit", "-q", "-m", "redesign");

    const week = newColorsThisWeek(root, drifts, 7, new Date("2026-12-05T12:00:00Z"));
    expect(week?.since).toBe("2026-11-28");
    // #ffbf00 was on the homepage (#FFBF00) before the week began.
    expect(week?.colors).toEqual(["#d77d00", "#292929", "#fff", "rgba(0,0,0,.82)", "#dedede", "#999", "#eee", "#111"]);
    // Nothing that old: a repo whose history starts this week is not "new this week".
    expect(newColorsThisWeek(root, drifts, 30, new Date("2026-12-05T12:00:00Z"))).toBeNull();
  });

  it("compares with the last commit before the date it names", async () => {
    // CodeRabbit on #52: the cut was a time of day (now minus 7 days) and the
    // line names only the date, so a commit made earlier that day was the
    // comparison. The cut is now the start of the date the line names.
    const root = mkdtempSync(join(tmpdir(), "buoy-show-week-cut-"));
    const git = (env: Record<string, string>, ...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "ignore", env: { ...process.env, ...env } });
    const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
    git({}, "init", "-q");
    git({}, "config", "user.email", "t@example.com");
    git({}, "config", "user.name", "t");
    write(root, "src/Lambgoat.Web/Views/Home/Index.cshtml", INDEX_CSHTML);
    git({}, "add", "-A");
    git(at("2026-11-20T12:00:00Z"), "commit", "-q", "-m", "homepage");
    write(root, "src/Lambgoat.Web/wwwroot/css/accent.css", ".accent { color: #d77d00; }\n");
    git({}, "add", "-A");
    git(at("2026-11-28T09:00:00Z"), "commit", "-q", "-m", "accent");
    const drifts = await redesign(root);

    const week = newColorsThisWeek(root, drifts, 7, new Date("2026-12-05T12:00:00Z"));
    expect(week?.since).toBe("2026-11-28");
    expect(week?.colors).toContain("#d77d00");
    const lines = formatShowSummary({
      projectName: "lambgoat-website", configured: false, componentCount: 1, frameworks: ["razor"],
      tokens: TOKENS, drifts, health: { score: 40, tier: "OK", suggestions: [] }, newThisWeek: week,
    });
    expect(lines.find((l) => l.startsWith("New this week"))).toMatch(/^New this week: \d+ colors not in the last commit before 2026-11-28: #d77d00, /);
  });

  it("leaves a commit made at midnight on that date out of the comparison", async () => {
    // CodeRabbit on #52 (33eaf98): git's --before keeps a commit made exactly
    // at the cut, and 00:00:00Z on the 28th is not "before 2026-11-28".
    const root = mkdtempSync(join(tmpdir(), "buoy-show-week-midnight-"));
    const git = (env: Record<string, string>, ...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "ignore", env: { ...process.env, ...env } });
    const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
    git({}, "init", "-q");
    git({}, "config", "user.email", "t@example.com");
    git({}, "config", "user.name", "t");
    write(root, "src/Lambgoat.Web/Views/Home/Index.cshtml", INDEX_CSHTML);
    git({}, "add", "-A");
    git(at("2026-11-20T12:00:00Z"), "commit", "-q", "-m", "homepage");
    write(root, "src/Lambgoat.Web/wwwroot/css/accent.css", ".accent { color: #d77d00; }\n");
    git({}, "add", "-A");
    git(at("2026-11-28T00:00:00Z"), "commit", "-q", "-m", "accent at midnight");
    const drifts = await redesign(root);

    const week = newColorsThisWeek(root, drifts, 7, new Date("2026-12-05T12:00:00Z"));
    expect(week?.since).toBe("2026-11-28");
    expect(week?.colors).toContain("#d77d00");
  });
});
