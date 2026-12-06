import { describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { calculateHealthScorePillar, countHardcodedValues, type DriftSignal, type HealthMetrics } from "@buoy-design/core";
import { checkStylesheets, stylesheetIssuesToDrifts } from "../stylesheet-drift.js";
import { driftHealthCounts } from "../health-metrics.js";
import { buildAutoConfig } from "../../config/auto-detect.js";
import { ScanOrchestrator } from "../../scan/orchestrator.js";
import { gatherHealthMetrics } from "../../commands/show.js";
import { formatShowSummary } from "../show-summary.js";

// admin.css from Lambgoat (ASP.NET Core site, plain CSS), unchanged.
const LAMBGOAT_ADMIN_CSS = join(__dirname, "fixtures/lambgoat/admin.css");

async function lambgoatDrifts(): Promise<DriftSignal[]> {
  const root = mkdtempSync(join(tmpdir(), "buoy-values-"));
  mkdirSync(join(root, "wwwroot/css"), { recursive: true });
  cpSync(LAMBGOAT_ADMIN_CSS, join(root, "wwwroot/css/admin.css"));
  return stylesheetIssuesToDrifts(await checkStylesheets(root, []), root);
}

const base = (counts: ReturnType<typeof driftHealthCounts>): HealthMetrics => ({
  ...counts, componentCount: 54, tokenCount: 46, hasUtilityFramework: false, hasDesignSystemLibrary: false,
});

describe("health metrics count values, not drift signals", () => {
  it("counts each hardcoded value in a stylesheet, not one per file", async () => {
    const drifts = await lambgoatDrifts();
    // One signal for the file, holding every value: #69c, #0077cc, #c93, six
    // badge colours on #fff, 18px, 15px, 6px...
    expect(drifts).toHaveLength(1);
    const values = drifts[0]!.details.affectedFiles!.length;
    expect(values).toBe(19);

    const counts = driftHealthCounts(drifts);
    expect(counts.hardcodedValueCount).toBe(19);
    expect(counts.totalDriftCount).toBe(19);
    expect(counts.highDensityFileCount).toBe(1);
    expect(counts.worstFile).toEqual({ path: "wwwroot/css/admin.css", issueCount: 19 });
    // #fff is set on seven lines; the message only names the first four values.
    expect(counts.topHardcodedColor).toEqual({ value: "#fff", count: 7 });
  });

  it("does not call a site with dozens of literals 'nearly there'", async () => {
    const result = calculateHealthScorePillar(base(driftHealthCounts(await lambgoatDrifts())));
    // Counting signals made this "Nearly there — just 1 hardcoded value left to tokenize".
    expect(result.suggestions.join("\n")).not.toMatch(/Nearly there|just 1 hardcoded value/);
    expect(result.suggestions[0]).toMatch(/^19 hardcoded values to extract/);
  });

  it("counts one value for signals without a per-occurrence list", () => {
    const drift = (type: DriftSignal["type"], affectedFiles?: string[]): DriftSignal => ({
      id: `${type}:${affectedFiles?.length ?? 0}`, type, severity: "info",
      source: { entityType: "component", entityId: "x", entityName: "X", location: "src/X.tsx:1" },
      message: "m", details: { affectedFiles }, detectedAt: new Date(),
    });
    const drifts = [
      drift("hardcoded-value", ["color: #fff (src/X.tsx:1)", "color: #000 (src/X.tsx:2)"]),
      drift("hardcoded-value"),
      drift("naming-inconsistency", ["a", "b", "c"]),
    ];
    expect(countHardcodedValues(drifts)).toBe(3);
    const counts = driftHealthCounts(drifts);
    expect(counts.hardcodedValueCount).toBe(3);
    expect(counts.totalDriftCount).toBe(4);
    expect(counts.namingInconsistencyCount).toBe(1);
  });

  const valueDrift = (location: string, affectedFiles: string[]): DriftSignal => ({
    id: location, type: "hardcoded-value", severity: "warning",
    source: { entityType: "component", entityId: location, entityName: "X", location },
    message: "m", details: { affectedFiles }, detectedAt: new Date(),
  });

  it("does not count the colour inside a Tailwind shadow as a colour choice", () => {
    const counts = driftHealthCounts([
      valueDrift("src/Card.tsx:2", ["shadow-[0_4px_12px_#0001] (line 2)", "hover:shadow-[0_1px_2px_#0001] (line 3)", "bg-[#f5f5f5] (line 4)"]),
      valueDrift("src/Glow.tsx:2", ["shadow-[#123456] (line 2)", "shadow-[#123456] (line 5)"]),
    ]);
    expect(counts.topHardcodedColor).toEqual({ value: "#123456", count: 2 });
  });

  it("sets aside only files vendored.ts confirms as shadcn/ui; a team's own components count", () => {
    const drifts = [
      // The team's own nested component named like a shadcn one: theirs.
      valueDrift("src/components/forms/input.tsx:9", ["color: #fff (line 9)", "color: #000 (line 10)"]),
      valueDrift("src/components/ui/forms/select.tsx:9", ["color: #fff (line 9)"]),
      // Under the ui folder components.json names: the library's.
      valueDrift("src/components/ui/select.tsx:4", ["color: #eee (line 4)", "color: #ddd (line 5)"]),
      valueDrift("src/app/page.tsx:3", ["color: #111 (line 3)"]),
    ];
    // d3e3b20 took the first two out of the total by their names alone.
    const counts = driftHealthCounts(drifts, { uiDirs: ["src/components/ui/"] });
    expect(counts.vendoredDriftCount).toBe(2);
    expect(counts.hardcodedValueCount).toBe(6);
    expect(counts.totalDriftCount).toBe(4);
    expect(counts.worstFile).toEqual({ path: "src/components/forms/input.tsx", issueCount: 2 });
    // Without a components.json nothing is the library's.
    const none = driftHealthCounts(drifts);
    expect(none.vendoredDriftCount).toBe(0);
    expect(none.totalDriftCount).toBe(6);
  });
});

describe("union members that name a choice are not design tokens", () => {
  // CodeRabbit on #49 (audit.ts:460): a types file next to one real colour
  // token. The scanner reads unions by their type name (Status, State,
  // Variant...), so 'open' and 'closed' counted as two tokens and the advice
  // said "You already define 3 tokens".
  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "buoy-union-"));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    return root;
  }
  const files = {
    "package.json": JSON.stringify({ name: "app", dependencies: { react: "^18.0.0" } }),
    "src/types.ts": [
      "export type Status = 'open' | 'closed';",
      "export type ButtonColor = 'primary' | 'danger';",
      "export type GapSize = '4px' | '8px';",
    ].join("\n") + "\n",
    "src/styles/tokens.css": ":root {\n  --color-brand: #ff4f00;\n}\n",
    "src/App.tsx": "import \"./styles/tokens.css\";\nexport function App() {\n  return <div style={{ color: '#123456' }}>hi</div>;\n}\n",
  };
  // Tokens on without a file list: the scanner finds the files itself,
  // types.ts included.
  async function config(root: string) {
    const { config } = await buildAutoConfig(root);
    config.sources.tokens = { ...config.sources.tokens!, enabled: true, files: [] };
    return config;
  }

  it("counts the colour token and the lengths, not 'open' and 'closed'", async () => {
    const root = project(files);
    const metrics = await gatherHealthMetrics(await config(root), { text: "" }, false, root);
    // --color-brand, plus GapSize's '4px' and '8px': literals that are values.
    // 'primary' and 'danger' name a choice even in a union called a colour.
    expect(metrics.tokenCount).toBe(3);
  });

  it("does not report a name-only member as missing from the canonical tokens", async () => {
    // CodeRabbit on #49: with a canonical source, 'open', 'closed', 'primary'
    // and 'danger' each became an orphaned-token signal and cut token health.
    const root = project(files);
    const cfg = await config(root);
    cfg.sources.tokens = { ...cfg.sources.tokens!, canonical: ["src/styles/**"] };
    const metrics = await gatherHealthMetrics(cfg, { text: "" }, false, root);
    // GapSize's '4px' and '8px' (values the canonical file does not hold),
    // and the canonical --color-brand no code token implements. Was 7.
    expect(metrics.orphanedTokenCount).toBe(3);
  });

  it("compares with the canonical tokens only when the code holds a value token", async () => {
    // CodeRabbit on #49: with only name-only members in the code, nothing is
    // compared, as in a project whose scan finds no code tokens at all.
    // There is no implementation to compare with, so every canonical token
    // would read "not implemented" (the code may use the canonical file
    // itself). Before #49 the names made the code side non-empty: 4 orphans
    // for the names, and --color-brand called unimplemented.
    const root = project({ ...files, "src/types.ts": "export type Status = 'open' | 'closed';\nexport type ButtonColor = 'primary' | 'danger';\n" });
    const cfg = await config(root);
    cfg.sources.tokens = { ...cfg.sources.tokens!, canonical: ["src/styles/**"] };
    const metrics = await gatherHealthMetrics(cfg, { text: "" }, false, root);
    expect(metrics.orphanedTokenCount).toBe(0);
  });

  it("keeps the names in the scan, marked, and leaves them out of the summary", async () => {
    const root = project(files);
    const { tokens } = await new ScanOrchestrator(await config(root), root).scan({ sources: ["tokens"] });
    const status = tokens.filter((t) => t.source.type === "typescript" && t.source.typeName === "Status");
    expect(status.map((t) => [t.name, t.metadata.nameOnly])).toEqual([["open", true], ["closed", true]]);
    const button = tokens.filter((t) => t.source.type === "typescript" && t.source.typeName === "ButtonColor");
    expect(button.map((t) => [t.name, t.metadata.nameOnly])).toEqual([["primary", true], ["danger", true]]);
    const gap = tokens.filter((t) => t.source.type === "typescript" && t.source.typeName === "GapSize");
    expect(gap.map((t) => [t.name, t.metadata.nameOnly])).toEqual([["4px", undefined], ["8px", undefined]]);

    const lines = formatShowSummary({
      projectName: "app", configured: false, componentCount: 1, frameworks: [], tokens, drifts: [],
      health: { score: 90, tier: "Great", suggestions: [] },
    });
    expect(lines[1]).toMatch(/· 3 tokens ·/);
  });
});
