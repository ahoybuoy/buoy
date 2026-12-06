import { describe, expect, it } from "vitest";
import { cpSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calculateHealthScorePillar, countHardcodedValues, type DriftSignal, type HealthMetrics } from "@buoy-design/core";
import { checkStylesheets, stylesheetIssuesToDrifts } from "../stylesheet-drift.js";
import { driftHealthCounts } from "../health-metrics.js";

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
