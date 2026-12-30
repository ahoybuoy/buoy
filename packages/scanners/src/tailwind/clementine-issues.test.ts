/**
 * Regression tests for GitHub issues #21 and #22: Tailwind p-[16px] is
 * reported, and a suggested class is one the project can apply.
 */
import { describe, expect, it, vi } from "vitest";
import { ArbitraryValueDetector } from "./arbitrary-detector.js";
import { exactTailwindClass } from "./exact-class.js";

vi.mock("fs", async () => {
  const memfs = await import("memfs");
  return memfs.fs;
});

describe("issue #21: Tailwind arbitrary spacing is a finding", () => {
  it("detects p-[16px]", async () => {
    const { vol } = await import("memfs");
    vol.fromJSON({
      "/project/src/ProbeTailwind.tsx": `
export const ProbeTailwind = () => (
  <div>
    <span className="bg-[#2563eb]">brand background</span>
    <span className="text-[#1a1a18]">ink text</span>
    <span className="p-[16px]">padded</span>
  </div>
);
`,
    });
    const detector = new ArbitraryValueDetector({ projectRoot: "/project", include: ["src/**/*.tsx"] });
    const values = await detector.detect();
    expect(values.map((v) => v.fullClass)).toEqual(expect.arrayContaining([
      "bg-[#2563eb]",
      "text-[#1a1a18]",
      "p-[16px]",
    ]));
  });
});

describe("issue #22: Tailwind fix suggestions are valid classes", () => {
  it("does not join a dotted token path onto a utility prefix", () => {
    expect(exactTailwindClass("bg-[#2563eb]")).not.toBe("bg-color.blue.6");
    expect(exactTailwindClass("text-[#1a1a18]")).not.toBe("text-color.gray.9");
  });

  it("falls back to a CSS variable class when no Tailwind theme key maps the token", async () => {
    const { describeArbitraryValues } = await import("./arbitrary-detector.js");
    const described = describeArbitraryValues(
      [
        { type: "color", value: "#2563eb", fullClass: "bg-[#2563eb]", file: "ProbeTailwind.tsx", line: 6, column: 1 },
        { type: "color", value: "#1a1a18", fullClass: "text-[#1a1a18]", file: "ProbeTailwind.tsx", line: 7, column: 1 },
      ],
      {
        replaced: new Set(["colors"]),
        designTokens: [
          { name: "color.blue.6", category: "color", value: { type: "color", hex: "#2563eb" } },
          { name: "color.gray.9", category: "color", value: { type: "color", hex: "#1a1a18" } },
          { name: "--color-blue-6", category: "color", aliases: ["color.blue.6"], value: { type: "color", hex: "#2563eb" } },
          { name: "--color-gray-9", category: "color", aliases: ["color.gray.9"], value: { type: "color", hex: "#1a1a18" } },
        ],
      },
    );
    const joined = described.tokenSuggestions.join("\n");
    expect(joined).not.toMatch(/bg-color\.blue\.6/);
    expect(joined).not.toMatch(/text-color\.gray\.9/);
    expect(joined).toMatch(/bg-\[var\(--color-blue-6\)\]/);
    expect(joined).not.toMatch(/hover:/);
    expect(joined).toMatch(/text-\[var\(--color-gray-9\)\]/);
  });

  it("maps p-[16px] to the spacing token CSS variable when one exists", async () => {
    const { describeArbitraryValues } = await import("./arbitrary-detector.js");
    const described = describeArbitraryValues(
      [{ type: "spacing", value: "16px", fullClass: "p-[16px]", file: "ProbeTailwind.tsx", line: 8, column: 1 }],
      { designTokens: [
        { name: "spacing.md", category: "spacing", value: { type: "spacing", value: 16, unit: "px" } },
        { name: "--spacing-md", category: "spacing", aliases: ["spacing.md"], value: { type: "spacing", value: 16, unit: "px" } },
      ] },
    );
    expect(described.tokenSuggestions.join("\n")).toMatch(/p-\[var\(--spacing-md\)\]/);
  });

  it("keeps variants and opacity on a token class", async () => {
    const { describeArbitraryValues } = await import("./arbitrary-detector.js");
    const described = describeArbitraryValues(
      [{ type: "color", value: "#2563eb", fullClass: "hover:bg-[#2563eb]/50", file: "a.tsx", line: 1, column: 1 }],
      { replaced: new Set(["colors"]), designTokens: [
        { name: "color.blue.6", category: "color", value: { type: "color", hex: "#2563eb" } },
        { name: "--color-blue-6", category: "color", aliases: ["color.blue.6"], value: { type: "color", hex: "#2563eb" } },
      ] },
    );
    expect(described.tokenSuggestions[0]).toBe("hover:bg-[#2563eb]/50 → hover:bg-[var(--color-blue-6)]/50");
  });
});
