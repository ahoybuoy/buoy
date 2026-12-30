/**
 * Regression tests for GitHub issues #18–#22 on the line-level checker
 * the agent hook and (mirrored) PR review use.
 */
import { describe, expect, it } from "vitest";
import type { DesignToken } from "@buoy-design/core";
import { resolveTokenAliases } from "@buoy-design/core";
import { extractFileSignals, issuesFromSignals, lineEdit } from "../file-check.js";
import { findTokensByValue } from "../project.js";

function token(
  name: string,
  value: DesignToken["value"],
  category: DesignToken["category"],
  extras: Partial<DesignToken> = {},
): DesignToken {
  return {
    id: name,
    name,
    category,
    value,
    source: { type: "json", path: "tokens.json" },
    aliases: extras.aliases ?? [],
    usedBy: [],
    metadata: extras.metadata ?? {},
    scannedAt: new Date(),
  };
}

const rawTokens = [
  token("color.green.6", { type: "color", hex: "#16a34a" }, "color", { metadata: { deprecated: true } }),
  token("color.blue.6", { type: "color", hex: "#2563eb" }, "color", { metadata: { deprecated: true } }),
  token("color.gray.9", { type: "color", hex: "#1a1a18" }, "color", { metadata: { deprecated: true } }),
  token("color.gray.0", { type: "color", hex: "#fafaf8" }, "color", { metadata: { deprecated: true } }),
  token("feedback.success", { type: "color", hex: "{color.green.6}" }, "color"),
  token("action.primary", { type: "color", hex: "{color.blue.6}" }, "color"),
  token("surface.default", { type: "color", hex: "{color.gray.0}" }, "color"),
  token("spacing.md", { type: "spacing", value: 16, unit: "px" }, "spacing"),
  token("radius.sm", { type: "raw", value: "4px" }, "border"),
  token("radius.md", { type: "raw", value: "6px" }, "border"),
  token("typography.font-size.sm", { type: "raw", value: "14px" }, "typography"),
  token("typography.font-size.md", { type: "raw", value: "16px" }, "typography"),
];

const tokens = resolveTokenAliases(rawTokens);

describe("issue #18: Mantine props", () => {
  it("reports c, bg and p literals", () => {
    const src = `import { Text } from '@mantine/core';
export const ProbeMantine = () => (
  <div>
    <Text c="#2563eb">brand colour prop</Text>
    <Text bg="#1a1a18">ink background prop</Text>
    <Text p={16}>spacing prop</Text>
  </div>
);
`;
    const issues = issuesFromSignals(extractFileSignals(src, "src/ProbeMantine.tsx"), tokens);
    expect(issues.map((i) => [i.line, i.current])).toEqual([
      [4, "#2563eb"],
      [5, "#1a1a18"],
      [6, "16px"],
    ]);
  });
});

describe("issue #19: semantic token wins over the primitive", () => {
  it("suggests feedback.success for #16a34a", () => {
    expect(findTokensByValue(tokens, "#16a34a", "color").map((t) => t.name)[0]).toBe("feedback.success");
  });

  it("names feedback.success on the hardcoded success colour", () => {
    const src = `const DOT = { online: '#16a34a' };\nexport const A = () => <span style={{ background: DOT.online }} />;\n`;
    const issues = issuesFromSignals(extractFileSignals(src, "src/PresenceIndicator.tsx"), tokens);
    const hit = issues.find((i) => i.current === "#16a34a");
    expect(hit?.suggested).toBe("feedback.success");
  });
});

describe("issue #20: near misses stay distinct from exact matches", () => {
  it("does not treat #2563ec as color.blue.6", () => {
    const src = `export const A = () => <div style={{ color: '#2563ec', background: '#1a1a19', borderRadius: '5px' }} />;\n`;
    const issues = issuesFromSignals(extractFileSignals(src, "src/ProbeNearMiss.tsx"), tokens);
    for (const issue of issues) {
      expect(issue.suggested).toBeUndefined();
      expect(issue.message).not.toMatch(/has a token/);
    }
    const color = issues.find((i) => i.current === "#2563ec")!;
    expect(color.message).toMatch(/close to action\.primary/);
    const radius = issues.find((i) => i.current === "5px")!;
    expect(radius.message).not.toContain("--radius-5");
    expect(radius.message).toMatch(/radius\.sm/);
    expect(radius.message).toMatch(/radius\.md/);
  });
});

describe("issue #21: previously missed literals", () => {
  it("finds a hex inside a border shorthand, p-[16px], and 15px type", () => {
    const border = `export const A = () => <div style={{ border: '2px solid #fafaf8' }} />;\n`;
    expect(extractFileSignals(border, "src/PresenceIndicator.tsx").map((s) => s.value)).toContain("#fafaf8");

    const tw = `export const A = () => <span className="p-[16px]" />;\n`;
    expect(extractFileSignals(tw, "src/ProbeTailwind.tsx").map((s) => s.value)).toContain("16px");

    const type = `export const A = () => <div style={{ fontSize: '15px' }} />;\n`;
    const issues = issuesFromSignals(extractFileSignals(type, "src/ProbeNearMiss.tsx"), tokens);
    expect(issues.map((i) => i.current)).toContain("15px");
    expect(issues[0]!.message).toMatch(/typography\.font-size\.sm/);
    expect(issues[0]!.message).toMatch(/typography\.font-size\.md/);
  });
});

describe("issue #22: Tailwind suggestions are applyable", () => {
  it("rewrites an arbitrary colour class through the discovered CSS variable", () => {
    const css = token("--cds-action-primary", { type: "color", hex: "#2563eb" }, "color", { aliases: ["action.primary"] });
    const src = `export const A = () => <span className="bg-[#2563eb] text-[#1a1a18]" />;\n`;
    const issues = issuesFromSignals(extractFileSignals(src, "src/ProbeTailwind.tsx"), [...tokens, css]);
    const bg = issues.find((i) => i.current === "#2563eb")!;
    expect(bg.suggested).toBe("var(--cds-action-primary)");
    expect(bg.suggested).not.toMatch(/color\.blue\.6/);
    const line = src.trim();
    expect(lineEdit(bg, line)?.after).toContain("bg-[var(--cds-action-primary)]");
  });

  it("does not treat an href fragment as a colour", () => {
    const src = `export const A = () => <a href="#2563eb">link</a>;\n`;
    expect(extractFileSignals(src, "src/A.tsx")).toEqual([]);
  });
});
