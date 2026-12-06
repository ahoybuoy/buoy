import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Component, DesignToken } from "@buoy-design/core";
import { SemanticDiffEngine, checkTokenUtilityUsage, detectTokenUtilities } from "@buoy-design/core";
import { checkStylesheets, stylesheetIssuesToDrifts } from "../stylesheet-drift.js";
import {
  committedColorFiles,
  countBySeverity,
  formatCheckReport,
  newColors,
  normalizeColor,
  valueFindings,
} from "../check-report.js";

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const token = (name: string, value: DesignToken["value"], category: DesignToken["category"], path: string, alternateValues?: unknown[]): DesignToken =>
  ({
    id: `${path}:${name}`, name, category, value, source: { type: "css", path },
    aliases: [], usedBy: [], metadata: alternateValues ? { alternateValues } : {}, scannedAt: new Date(),
  }) as DesignToken;

// Cut from Lambgoat (ASP.NET Core): the committed site, then the homepage
// redesign staged on top of it. `buoy drift check --staged` printed only
// "+ Check passed (1 drift below threshold)" for this stylesheet.
const TOKENS_CSS = [
  ":root {",
  "    --color-surface:     #ffffff;",
  "    --color-text-inverse:#ffffff;",
  "    --space-md: 16px;",
  "}",
  ".dark-mode {",
  "    --color-surface:    #1e1e1f;",
  "}",
].join("\n");
const INDEX_CSHTML =
  '                    {<div class="home-photo-overlay" style="top: 0; right: 0; bottom: unset !important; border-bottom-left-radius: 12px; color:#FFBF00">New Music</div>}\n';
const SUBSCRIBE_CSHTML = "<style>\n    .fine-print {\n        color: #999;\n    }\n</style>\n";
const LOGIN_CSHTML = "<style>\n    .login-footer {\n        border-top: 1px solid #eee;\n    }\n</style>\n";
const APP_OFFLINE_HTM = "<script>\n                drawPixelRect(px + 2, py - 8, 14, 8, '#ddd');\n</script>\n";
const CKEDITOR_JS = ".ck-content hr{background:#dedede;border:0;}\n";
const MOSHPIT_PLAN_MD = "```css\n.board {\n    color: #111;\n}\n```\n";
const HOME_REDESIGN_CSS = [
  "/* Homepage editorial layout. All content and links remain live Razor data. */",
  ".homepage-news .home-title { font-size: 19px; font-weight: 800; line-height: 1.1; margin: 0 0 12px; }",
  ".homepage-leads, .homepage-news-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }",
  ".homepage-lead a:hover, .homepage-news-row:hover, .homepage-trending-row:hover, .homepage-game-row:hover { color: #d77d00; }",
  ".homepage-lead-image { position: relative; aspect-ratio: 1.9; overflow: hidden; background: #292929; border-radius: 3px; }",
  ".homepage-image-date, .homepage-image-comments, .homepage-new-music { position: absolute; bottom: 0; padding: 5px 8px; color: #fff; background: rgba(0,0,0,.82); font-size: 11px; font-weight: 700; text-transform: uppercase; }",
  ".homepage-image-date { left: 0; } .homepage-image-comments { right: 0; } .homepage-new-music { top: 0; bottom: auto; right: 0; color: #ffbf00; }",
  ".homepage-news-row { min-height: 32px; display: flex; align-items: baseline; gap: 8px; border-bottom: 1px solid #dedede; padding: 6px 0; font-size: 14px; font-weight: 700; line-height: 1.2; }",
  ".homepage-game-play { padding: 3px 10px; border: 1px solid #999; border-radius: 3px; background: #eee; color: #111; font-size: 11px; font-weight: 700; text-transform: uppercase; }",
  ".homepage-news-row time, .homepage-comment-count { white-space: nowrap; font-size: 10px; font-weight: 600; text-transform: uppercase; }",
  ".homepage-game-row { display: flex; align-items: center; gap: 10px; border-bottom: 1px solid #ddd; padding: 6px 0; }",
].join("\n") + "\n";

function lambgoatRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "buoy-check-report-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  write(root, "src/Lambgoat.Web/wwwroot/css/tokens.css", TOKENS_CSS);
  write(root, "src/Lambgoat.Web/Views/Home/Index.cshtml", INDEX_CSHTML);
  write(root, "src/Lambgoat.Web/Views/Account/Subscribe.cshtml", SUBSCRIBE_CSHTML);
  write(root, "src/Lambgoat.Web/Views/Account/LogIn.cshtml", LOGIN_CSHTML);
  write(root, ".github/App_Offline.htm", APP_OFFLINE_HTM);
  write(root, "src/Lambgoat.Web/wwwroot/assets/vendor/ckeditor5/build/ckeditor.js", CKEDITOR_JS);
  write(root, "docs/plans/2026-03-14-moshpit-multiplayer-impl.md", MOSHPIT_PLAN_MD);
  git("add", "-A");
  git("commit", "-q", "-m", "site");
  write(root, "src/Lambgoat.Web/wwwroot/css/home-redesign.css", HOME_REDESIGN_CSS);
  git("add", "-A");
  return root;
}

const TOKENS = [
  token("--color-surface", { type: "color", hex: "#ffffff" }, "color", "src/Lambgoat.Web/wwwroot/css/tokens.css", [{ type: "color", hex: "#1e1e1f" }]),
  token("--color-text-inverse", { type: "color", hex: "#ffffff" }, "color", "src/Lambgoat.Web/wwwroot/css/tokens.css"),
  token("--space-md", { type: "spacing", value: 16, unit: "px" }, "spacing", "src/Lambgoat.Web/wwwroot/css/tokens.css"),
  // An early token export the config names but no page loads.
  token("--font-size-2xs", { type: "raw", value: "10px" }, "typography", "src/Lambgoat.Web/design-tokens.css"),
];
const UNLOADED = [{ path: "src/Lambgoat.Web/design-tokens.css", tokens: 46, named: true }];

const FINDINGS = 22;

async function redesignDrifts(root: string) {
  const issues = await checkStylesheets(root, TOKENS);
  return stylesheetIssuesToDrifts(issues.filter((i) => i.file.endsWith("home-redesign.css")), root);
}

describe("drift check report (Lambgoat homepage redesign)", () => {
  it("leads with the colours the change brings that the committed code never uses", async () => {
    const root = lambgoatRepo();
    const drifts = await redesignDrifts(root);
    const lines = formatCheckReport({ drifts, tokens: TOKENS, committedColors: committedColorFiles(root) });

    // #ffbf00 is on the homepage already (#FFBF00 in Index.cshtml), #999 and
    // #eee are in account pages, #fff is a token. #dedede is only in a vendored editor bundle and #111 only in a
    // plan doc: neither is the site using them.
    expect(lines[0]).toBe("Adds 5 colors this codebase has never used: #d77d00, #292929, rgba(0,0,0,.82), #dedede, #111");
  });

  it("prints every value on its line, with the token that holds it or where else the colour is used", async () => {
    const root = lambgoatRepo();
    const drifts = await redesignDrifts(root);
    expect(drifts).toHaveLength(1); // one grouped finding for the file...
    const findings = valueFindings(drifts);
    expect(countBySeverity(drifts).total).toBe(findings.length); // ...counted per value
    expect(findings).toHaveLength(FINDINGS);

    const lines = formatCheckReport({ drifts, tokens: TOKENS, committedColors: committedColorFiles(root), limit: Infinity });
    const row = (line: number, value: string) =>
      lines.find((l) => new RegExp(`^\\s+${line}\\s.*\\s${value.replace(/[().]/g, "\\$&")}(\\s|$)`).test(l));

    expect(lines).toContain("src/Lambgoat.Web/wwwroot/css/home-redesign.css");
    expect(row(3, "16px")).toMatch(/→ var\(--space-md\)$/);
    expect(row(4, "#d77d00")).toMatch(/new to this codebase$/);
    expect(row(6, "#fff")).toMatch(/→ var\(--color-text-inverse\)$/);
    expect(row(7, "#ffbf00")).toMatch(/also in 1 file$/);
    expect(row(2, "19px")).toBeDefined();
    // The font-size swap is for the font size only, never the 10px gap below it.
    expect(row(10, "10px")).toMatch(/→ var\(--font-size-2xs\)( \*)?$/);
    expect(row(11, "10px")).toMatch(/\s10px$/);
    expect(row(11, "#ddd")).toMatch(/also in 1 file$/);
    // --color-surface turns #1e1e1f in dark mode: never offered for a fixed #fff.
    expect(lines.join("\n")).not.toContain("--color-surface");
  });

  it("marks a token only an unloaded stylesheet defines, and says why once", async () => {
    const root = lambgoatRepo();
    const drifts = await redesignDrifts(root);
    const lines = formatCheckReport({ drifts, tokens: TOKENS, unloadedTokenFiles: UNLOADED, limit: Infinity });
    expect(lines.find((l) => /^\s+10\s.*\s10px\s/.test(l))).toMatch(/→ var\(--font-size-2xs\) \*$/);
    expect(lines.find((l) => /^\s+3\s.*\s16px\s/.test(l))).toMatch(/→ var\(--space-md\)$/);
    expect(lines.at(-1)).toBe(
      "* src/Lambgoat.Web/design-tokens.css: 46 tokens, none used anywhere (no page loads this file and no code uses a name only it defines). Its var()s resolve to nothing until a page loads it.",
    );
  });

  it("caps long lists and says how to see the rest", async () => {
    const root = lambgoatRepo();
    const drifts = await redesignDrifts(root);
    const total = valueFindings(drifts).length;
    const lines = formatCheckReport({ drifts, committedColors: null, limit: 5, moreHint: "buoy drift check --staged --json lists every value" });
    expect(lines.filter((l) => /^\s+\d+\s/.test(l))).toHaveLength(5);
    expect(lines.at(-1)).toBe(`  … and ${total - 5} more (buoy drift check --staged --json lists every value)`);
    // Without a commit to compare against, nothing is called new.
    expect(lines.join("\n")).not.toContain("never used");
  });
});

describe("colour identity", () => {
  it("treats short, long and opaque-alpha hex as one colour", () => {
    expect(normalizeColor("#FFF")).toBe("#ffffff");
    expect(normalizeColor("#ffffffff")).toBe("#ffffff");
    expect(normalizeColor("rgba( 0, 0, 0, .82 )")).toBe("rgba(0,0,0,.82)");
    // CodeRabbit on #52 (tokenValueKey had the same rule): stripping every
    // space made rgb(1 23 4) and rgb(12 3 4) one colour.
    expect(normalizeColor("rgb(1 23 4)")).not.toBe(normalizeColor("rgb(12 3 4)"));
    const committed = new Map([["#ffbf00", new Set(["Index.cshtml"])]]);
    expect(newColors([{ file: "a.css", label: "colour", value: "#FFBF00", severity: "warning" }], committed)).toEqual([]);
  });

  it("reads a colour in a Tailwind class with variants", () => {
    const drift = {
      id: "d", type: "hardcoded-value", severity: "warning", message: "",
      source: { entityType: "component", entityId: "c", entityName: "Hero", location: "src/Hero.tsx:2" },
      details: { affectedFiles: ["md:bg-[#d77d00] (line 2)", "bg-[#fff] (line 3)", "(line 4)"] },
      detectedAt: new Date(),
    } as never;
    const lines = formatCheckReport({ drifts: [drift], committedColors: new Map([["#ffffff", new Set(["src/a.css"])]]) });
    expect(lines[0]).toBe("Adds 1 color this codebase has never used: #d77d00");
    expect(lines.find((l) => l.includes("md:bg-[#d77d00]"))).toMatch(/^\s+2\s+md:bg-\[#d77d00\]\s+#d77d00\s+new to this codebase$/);
    // The count in the pass/fail line is the rows the report lists; an entry
    // with no value is not a finding.
    expect(countBySeverity([drift]).total).toBe(2);
    expect(valueFindings([drift])).toHaveLength(2);
  });

  it("has nothing to compare against outside git", () => {
    expect(committedColorFiles(mkdtempSync(join(tmpdir(), "buoy-no-git-")))).toBeNull();
  });
});

describe("value rows (CodeRabbit on #51)", () => {
  const component = (hardcodedValues: NonNullable<Component["metadata"]["hardcodedValues"]>): Component =>
    ({
      id: "react:src/Card.tsx:Card", name: "Card",
      source: { type: "react", path: "src/Card.tsx", exportName: "Card", line: 1 },
      props: [], variants: [], slots: [], dependencies: [],
      metadata: { hardcodedValues },
      scannedAt: new Date(),
    }) as unknown as Component;

  it("gives each value the token for its own property: a font-size token is no padding fix", () => {
    // Only a font-size token holds 16px. tokenSuggestions reads "16px → token"
    // by value alone, so the padding row was handed the font-size token.
    const card = component([
      { type: "spacing", value: "16px", property: "padding", location: "line 3" },
      { type: "fontSize", value: "16px", property: "fontSize", location: "line 4" },
    ]);
    const fontSize = token("--font-size-md", { type: "spacing", value: 16, unit: "px" }, "typography", "src/tokens.css");
    const { drifts } = new SemanticDiffEngine().analyzeComponents([card], { availableTokens: [fontSize] });
    const rows = valueFindings(drifts).map((f) => [f.line, f.label, f.value, f.token]);
    expect(rows).toEqual([
      [3, "padding", "16px", undefined],
      [4, "fontSize", "16px", expect.stringContaining("--font-size-md")],
    ]);
  });

  it("lists every value it counts, once, when the utility check reports it too", () => {
    // checkUtilities drifts carried only `details.actual`: counted, never listed.
    const card = component([
      { type: "spacing", value: "16px", property: "padding", location: "line 3" },
      { type: "color", value: "#ff0000", property: "color", location: "line 4" },
    ]);
    const utilities = detectTokenUtilities([card], [{ file: "src/theme.ts", content: "export { getSpacing, getColor };\n" }]);
    const utilityDrifts = checkTokenUtilityUsage([card], utilities);
    expect(utilityDrifts.length).toBeGreaterThan(0);
    const { drifts } = new SemanticDiffEngine().analyzeComponents([card], {});
    const all = [...drifts, ...utilityDrifts];

    const rows = valueFindings(all);
    expect(rows.map((f) => [f.file, f.line, f.label, f.value])).toEqual([
      ["src/Card.tsx", 3, "padding", "16px"],
      ["src/Card.tsx", 4, "color", "#ff0000"],
    ]);
    // The colour is a warning from the component check; the utility check says info.
    expect(rows.find((f) => f.value === "#ff0000")?.severity).toBe("warning");
    const counts = countBySeverity(all);
    expect(counts.total).toBe(rows.length);
    expect(counts).toMatchObject({ warning: 1, info: 1 });
  });

  it("keeps one row per component when two components write the same value on one line", () => {
    // CodeRabbit on #52: rows merged by file, line, property and value, so
    // two components on one line (`const A = …; const B = …`) listed one.
    const a = component([{ type: "color", value: "#ff0000", property: "color", location: "line 2" }]);
    const b = {
      ...component([{ type: "color", value: "#ff0000", property: "color", location: "line 2" }]),
      id: "react:src/Card.tsx:CardTitle", name: "CardTitle",
    } as Component;
    const { drifts } = new SemanticDiffEngine().analyzeComponents([a, b], {});
    expect(drifts.filter((d) => d.type === "hardcoded-value")).toHaveLength(2);
    expect(valueFindings(drifts).map((f) => [f.file, f.line, f.value])).toEqual([
      ["src/Card.tsx", 2, "#ff0000"],
      ["src/Card.tsx", 2, "#ff0000"],
    ]);
    expect(countBySeverity(drifts).total).toBe(2);
  });

  it("counts each write the utility check reports, one finding per write", () => {
    // CodeRabbit on #52: the utility check makes one finding per write, so
    // two identical writes on one line were merged as one value seen twice.
    const card = component([
      { type: "color", value: "#ff0000", property: "color", location: "line 4" },
      { type: "color", value: "#ff0000", property: "color", location: "line 4" },
    ]);
    const utilities = detectTokenUtilities([card], [{ file: "src/theme.ts", content: "export { getColor };\n" }]);
    const utilityDrifts = checkTokenUtilityUsage([card], utilities);
    expect(utilityDrifts).toHaveLength(2);
    expect(valueFindings(utilityDrifts)).toHaveLength(2);
    // With the component check naming the same two writes: still two.
    const { drifts } = new SemanticDiffEngine().analyzeComponents([card], {});
    expect(valueFindings([...utilityDrifts, ...drifts])).toHaveLength(2);
    expect(valueFindings([...drifts, ...utilityDrifts])).toHaveLength(2);
  });

  it("merges the two checks' rows for writes with no line, as for located ones", () => {
    // CodeRabbit on #52 (33eaf98): a template write ("template", no line)
    // skipped the merge, so the component and utility checks each listed it.
    const card = component([
      { type: "color", value: "#ff0000", property: "color", location: "template" },
      { type: "color", value: "#ff0000", property: "color", location: "template" },
    ]);
    const utilities = detectTokenUtilities([card], [{ file: "src/theme.ts", content: "export { getColor };\n" }]);
    const utilityDrifts = checkTokenUtilityUsage([card], utilities);
    const { drifts } = new SemanticDiffEngine().analyzeComponents([card], {});
    const rows = valueFindings([...drifts, ...utilityDrifts]);
    // Two writes, each listed once, at the component check's severity.
    expect(rows.map((f) => [f.line, f.value, f.severity])).toEqual([
      [undefined, "#ff0000", "warning"],
      [undefined, "#ff0000", "warning"],
    ]);
    expect(countBySeverity([...drifts, ...utilityDrifts]).total).toBe(2);
  });

  it("still counts and lists a hardcoded-value finding that names no value", () => {
    const drift = {
      id: "d", type: "hardcoded-value", severity: "info", message: "Card hardcodes a value",
      source: { entityType: "component", entityId: "c", entityName: "Card", location: "src/Card.tsx:7" },
      details: {}, detectedAt: new Date(),
    } as never;
    expect(valueFindings([drift])).toEqual([
      { file: "src/Card.tsx", line: 7, label: "", value: "Card hardcodes a value", severity: "info" },
    ]);
    expect(countBySeverity([drift]).total).toBe(1);
  });
});
