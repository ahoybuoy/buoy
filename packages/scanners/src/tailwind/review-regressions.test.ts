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

const spacing16 = [{ name: "spacing.md", category: "spacing", value: { type: "spacing", value: 16, unit: "px" } }];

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
    const tokens = [{ name: "border.width", category: "border", value: { type: "raw", value: "2px" } }];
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
});
