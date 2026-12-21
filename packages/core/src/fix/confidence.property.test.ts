import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { scoreColorConfidence, type ConfidenceResult } from "./confidence.js";
import type { DesignToken } from "../models/token.js";
import type { ConfidenceLevel } from "../models/fix.js";

const NUM_RUNS = 200;

const LEVEL_RANK: Record<ConfidenceLevel, number> = {
  exact: 4,
  high: 3,
  medium: 2,
  low: 1,
};

const hex6Arb = fc
  .integer({ min: 0, max: 0xffffff })
  .map((n) => `#${n.toString(16).padStart(6, "0")}`);

const hex3Arb = fc.integer({ min: 0, max: 0xfff }).map((n) => {
  const digits = n.toString(16).padStart(3, "0");
  return `#${digits}`;
});

function expandHex3(hex: string): string {
  const digits = hex.slice(1);
  return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
}

function colorToken(hex: string): DesignToken {
  return {
    id: `token:${hex}`,
    name: "color.generated",
    category: "color",
    value: { type: "color", hex },
    source: { type: "json", path: "generated.json" },
    aliases: [],
    usedBy: [],
    metadata: {},
    scannedAt: new Date(0),
  };
}

function spacingToken(): DesignToken {
  return {
    id: "token:spacing",
    name: "spacing.md",
    category: "spacing",
    value: { type: "spacing", value: 16, unit: "px" },
    source: { type: "json", path: "generated.json" },
    aliases: [],
    usedBy: [],
    metadata: {},
    scannedAt: new Date(0),
  };
}

function assertBoundedScore(result: ConfidenceResult): void {
  expect(Number.isNaN(result.score)).toBe(false);
  expect(Number.isFinite(result.score)).toBe(true);
  expect(result.score).toBeGreaterThanOrEqual(0);
  expect(result.score).toBeLessThanOrEqual(100);
  expect(["exact", "high", "medium", "low"]).toContain(result.level);
}

describe("scoreColorConfidence properties", () => {
  it("always returns a finite score in [0, 100]", () => {
    fc.assert(
      fc.property(fc.string(), hex6Arb, (original, hex) => {
        assertBoundedScore(scoreColorConfidence(original, colorToken(hex)));
        assertBoundedScore(scoreColorConfidence(original, spacingToken()));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is reflexive for exact hex matches", () => {
    fc.assert(
      fc.property(hex6Arb, (hex) => {
        const result = scoreColorConfidence(hex, colorToken(hex));
        expect(result.score).toBe(100);
        expect(result.level).toBe("exact");
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("is invariant to hex case", () => {
    fc.assert(
      fc.property(hex6Arb, hex6Arb, (original, tokenHex) => {
        const lower = scoreColorConfidence(
          original.toLowerCase(),
          colorToken(tokenHex.toLowerCase()),
        );
        const upper = scoreColorConfidence(
          original.toUpperCase(),
          colorToken(tokenHex.toUpperCase()),
        );
        const mixed = scoreColorConfidence(
          original.toUpperCase(),
          colorToken(tokenHex.toLowerCase()),
        );

        expect(upper).toEqual(lower);
        expect(mixed.score).toBe(lower.score);
        expect(mixed.level).toBe(lower.level);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("treats 3-digit and 6-digit shorthand as the same color", () => {
    fc.assert(
      fc.property(hex3Arb, (shortHex) => {
        const longHex = expandHex3(shortHex);
        const shortVsLong = scoreColorConfidence(shortHex, colorToken(longHex));
        const longVsShort = scoreColorConfidence(longHex, colorToken(shortHex));
        const shortVsShort = scoreColorConfidence(
          shortHex,
          colorToken(shortHex),
        );
        const longVsLong = scoreColorConfidence(longHex, colorToken(longHex));

        for (const result of [
          shortVsLong,
          longVsShort,
          shortVsShort,
          longVsLong,
        ]) {
          expect(result.score).toBe(100);
          expect(result.level).toBe("exact");
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("treats a 6-digit original as an exact match for a 3-digit token hex", () => {
    const result = scoreColorConfidence("#000000", colorToken("#000"));
    expect(result.score).toBe(100);
    expect(result.level).toBe("exact");
  });

  it("does not treat a transparent token as an exact match for an opaque color", () => {
    const result = scoreColorConfidence("#000000", colorToken("#00000000"));
    expect(result.level).not.toBe("exact");
    expect(result.score).toBeLessThan(100);
  });

  it("orders score bands strictly: exact > high > medium > low", () => {
    fc.assert(
      fc.property(hex6Arb, hex6Arb, hex6Arb, (tokenHex, left, right) => {
        const token = colorToken(tokenHex);
        const a = scoreColorConfidence(left, token);
        const b = scoreColorConfidence(right, token);
        assertBoundedScore(a);
        assertBoundedScore(b);

        if (a.level === "exact") expect(a.score).toBe(100);
        if (b.level === "exact") expect(b.score).toBe(100);

        if (LEVEL_RANK[a.level] > LEVEL_RANK[b.level]) {
          expect(a.score).toBeGreaterThan(b.score);
        } else if (LEVEL_RANK[b.level] > LEVEL_RANK[a.level]) {
          expect(b.score).toBeGreaterThan(a.score);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("handles malformed and arbitrary color strings safely", () => {
    fc.assert(
      fc.property(fc.string(), fc.string(), (original, tokenHex) => {
        expect(() =>
          scoreColorConfidence(original, colorToken(tokenHex)),
        ).not.toThrow();
        assertBoundedScore(
          scoreColorConfidence(original, colorToken(tokenHex)),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
