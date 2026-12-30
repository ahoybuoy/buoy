/**
 * Regression tests for the independent review of PR #57.
 */
import { describe, expect, it, vi } from "vitest";
import { describeArbitraryValues } from "./arbitrary-detector.js";

vi.mock("fs", async () => {
  const memfs = await import("memfs");
  return memfs.fs;
});

function suggest(fullClass: string, type: "spacing" | "border" | "typography" | "color", value: string, tokens: unknown[]) {
  return describeArbitraryValues(
    [{ type, value, fullClass, file: "a.tsx", line: 1, column: 1 }],
    { designTokens: tokens as never },
  ).tokenSuggestions.join("\n");
}

const spacing16 = [
  { name: "spacing.md", category: "spacing", value: { type: "spacing", value: 16, unit: "px" } },
  { name: "--spacing-md", category: "spacing", aliases: ["spacing.md"], value: { type: "spacing", value: 16, unit: "px" } },
];

describe("H1: negative arbitrary values keep their sign", () => {
  it("rewrites -mt-[16px] and md:-mx-[16px] without dropping the minus", () => {
    expect(suggest("-mt-[16px]", "spacing", "16px", spacing16)).toBe("-mt-[16px] → -mt-[var(--spacing-md)]");
    expect(suggest("md:-mx-[16px]", "spacing", "16px", spacing16)).toBe("md:-mx-[16px] → md:-mx-[var(--spacing-md)]");
  });
});

describe("H2: non-spacing lengths keep their CSS type", () => {
  const spacing2 = [{ name: "spacing.md", category: "spacing", value: { type: "spacing", value: 2, unit: "px" } }];

  it("does not map border, outline, ring, or leading onto a spacing token", () => {
    expect(suggest("border-[2px]", "border", "2px", spacing2)).not.toMatch(/spacing/);
    expect(suggest("outline-[2px]", "border", "2px", spacing2)).not.toMatch(/spacing/);
    expect(suggest("ring-[2px]", "border", "2px", spacing2)).not.toMatch(/spacing/);
    expect(suggest("leading-[16px]", "typography", "16px", spacing16)).not.toMatch(/spacing/);
  });

  it("adds a length hint when a border width token matches", () => {
    const tokens = [{ name: "--border-width", category: "border", value: { type: "raw", value: "2px" } }];
    expect(suggest("border-[2px]", "border", "2px", tokens)).toBe("border-[2px] → border-[length:var(--border-width)]");
  });
});

describe("H4: semantic CSS variables and theme-varying tokens", () => {
  it("prefers --cds-feedback-success over --cds-color-green-6", () => {
    const text = suggest("bg-[#16a34a]", "color", "#16a34a", [
      { name: "--cds-color-green-6", category: "color", value: { type: "color", hex: "#16a34a" } },
      { name: "--cds-feedback-success", category: "color", aliases: ["feedback.success"], value: { type: "color", hex: "#16a34a" } },
    ]);
    expect(text).toContain("--cds-feedback-success");
    expect(text).not.toContain("--cds-color-green-6");
  });

  it("does not offer a CSS variable that changes in dark mode", () => {
    const text = suggest("bg-[#ffffff]", "color", "#ffffff", [
      {
        name: "--surface",
        category: "color",
        value: { type: "color", hex: "#ffffff" },
        metadata: { alternateValues: [{ type: "color", hex: "#0f172a" }] },
      },
    ]);
    expect(text).not.toContain("--surface");
  });

  it("does not invent a CSS variable from a JSON token path", () => {
    expect(suggest("p-[16px]", "spacing", "16px", [
      { name: "spacing.md", category: "spacing", value: { type: "spacing", value: 16, unit: "px" } },
    ])).toBe("p-[16px] → p-4");
  });

  it("still suggests a border-width token when the spacing theme has the same pixel value", async () => {
    const { describeArbitraryValues } = await import("./arbitrary-detector.js");
    const described = describeArbitraryValues(
      [{ type: "border", value: "3px", fullClass: "border-[3px]", file: "a.tsx", line: 1, column: 1 }],
      {
        themeSizes: { spacing: new Set([3]), text: new Set(), radius: new Set() },
        designTokens: [{ name: "--border-width-thick", category: "border", value: { type: "raw", value: "3px" } }],
      },
    );
    expect(described.tokenSuggestions.join("\n")).toContain("--border-width-thick");
  });

  it("matches a colour type hint and keeps a shadow colour hint", () => {
    expect(suggest("bg-[color:#123456]", "color", "color:#123456", [
      { name: "--brand", category: "color", value: { type: "color", hex: "#123456" } },
    ])).toContain("bg-[var(--brand)]");
    expect(suggest("shadow-[#112233]", "color", "#112233", [
      { name: "--color-x", category: "color", value: { type: "color", hex: "#112233" } },
    ])).toBe("shadow-[#112233] → shadow-[color:var(--color-x)]");
  });

  it("does not use a line-height token for font size or tracking", () => {
    const tokens = [{ name: "--line-height-body", category: "typography", value: { type: "raw", value: "17px" } }];
    expect(suggest("text-[17px]", "typography", "17px", tokens)).not.toContain("line-height");
    expect(suggest("tracking-[17px]", "typography", "17px", tokens)).not.toContain("line-height");
  });

  it("withholds a CSS variable defined differently in two files", () => {
    const text = suggest("bg-[#ffffff]", "color", "#ffffff", [
      { name: "--surface", category: "color", value: { type: "color", hex: "#ffffff" } },
      { name: "--surface", category: "color", value: { type: "color", hex: "#000000" } },
    ]);
    expect(text).not.toContain("--surface");
  });
});
