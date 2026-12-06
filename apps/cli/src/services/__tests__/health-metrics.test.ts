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
});
