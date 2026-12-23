import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { DriftAggregator, type AggregatorOptions } from "./drift-aggregator.js";
import type { DriftSignal, DriftType, Severity } from "../models/drift.js";

const NUM_RUNS = 150;

const driftTypeArb = fc.constantFrom<DriftType>(
  "deprecated-pattern",
  "accessibility-conflict",
  "semantic-mismatch",
  "orphaned-component",
  "orphaned-token",
  "value-divergence",
  "naming-inconsistency",
  "missing-documentation",
  "hardcoded-value",
  "framework-sprawl",
  "unused-component",
  "unused-token",
  "color-contrast",
  "repeated-pattern",
);

const severityArb = fc.constantFrom<Severity>("critical", "warning", "info");

const signalArb: fc.Arbitrary<Omit<DriftSignal, "id">> = fc.record({
  type: driftTypeArb,
  severity: severityArb,
  source: fc.record({
    entityType: fc.constantFrom("component", "token"),
    entityId: fc.oneof(
      fc.uuid(),
      fc.constantFrom("button", "card", "modal", "input"),
    ),
    entityName: fc.constantFrom("Button", "Card", "Modal", "Input"),
    location: fc.oneof(
      fc.constantFrom(
        "src/components/Button.tsx",
        "src/components/Card.tsx",
        "src/legacy/Modal.tsx",
        "lib/tokens.ts",
        "Button.tsx",
      ),
      fc.string({ minLength: 1, maxLength: 24 }),
    ),
  }),
  message: fc.string({ maxLength: 32 }),
  details: fc.record({
    actual: fc.option(
      fc.oneof(
        fc.constantFrom("#3b82f6", "#ef4444", "16px", "8px"),
        fc.string({ maxLength: 8 }),
      ),
      { nil: undefined },
    ),
    tokenSuggestions: fc.option(
      fc.array(
        fc.constantFrom(
          "#3b82f6 → colors.primary (95%)",
          "#ef4444 → colors.danger (90%)",
          "16px → spacing.md (100%)",
        ),
        { maxLength: 2 },
      ),
      { nil: undefined },
    ),
  }),
  detectedAt: fc.constant(new Date(0)),
});

const uniqueSignalsArb = fc.array(signalArb, { maxLength: 24 }).map((signals) =>
  signals.map((signal, index) => ({
    ...signal,
    id: `drift-${index}`,
  })),
);

const optionsArb: fc.Arbitrary<AggregatorOptions> = fc.record({
  minGroupSize: fc.integer({ min: 1, max: 4 }),
  strategies: fc.subarray(["value", "suggestion", "path", "entity"] as const, {
    minLength: 1,
  }),
  pathPatterns: fc.subarray(["src/legacy/**", "src/components/*"], {
    minLength: 0,
  }),
});

function collectOutputIds(
  result: ReturnType<DriftAggregator["aggregate"]>,
): string[] {
  return [
    ...result.groups.flatMap((group) =>
      group.signals.map((signal) => signal.id),
    ),
    ...result.ungrouped.map((signal) => signal.id),
  ];
}

describe("aggregateDriftSignals properties", () => {
  it("conserves signals: grouped totals + ungrouped equals totalSignals and input length", () => {
    fc.assert(
      fc.property(uniqueSignalsArb, optionsArb, (signals, options) => {
        const result = new DriftAggregator(options).aggregate(signals);
        const groupedCount = result.groups.reduce(
          (sum, group) => sum + group.totalCount,
          0,
        );

        expect(groupedCount + result.ungrouped.length).toBe(
          result.totalSignals,
        );
        expect(result.totalSignals).toBe(signals.length);
        expect(result.totalGroups).toBe(result.groups.length);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("conserves severity counts inside every group", () => {
    fc.assert(
      fc.property(uniqueSignalsArb, optionsArb, (signals, options) => {
        const result = new DriftAggregator(options).aggregate(signals);

        for (const group of result.groups) {
          const severityTotal =
            group.bySeverity.critical +
            group.bySeverity.warning +
            group.bySeverity.info;
          expect(severityTotal).toBe(group.totalCount);
          expect(group.totalCount).toBe(group.signals.length);

          const counted = { critical: 0, warning: 0, info: 0 };
          for (const signal of group.signals) {
            counted[signal.severity] += 1;
          }
          expect(group.bySeverity).toEqual(counted);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("never drops or duplicates signal IDs", () => {
    fc.assert(
      fc.property(uniqueSignalsArb, optionsArb, (signals, options) => {
        const result = new DriftAggregator(options).aggregate(signals);
        const inputIds = signals.map((signal) => signal.id).sort();
        const outputIds = collectOutputIds(result).sort();

        expect(outputIds).toEqual(inputIds);
        expect(new Set(outputIds).size).toBe(outputIds.length);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
