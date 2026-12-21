/**
 * Regression tests for GitHub issues #19, #20 and #21: fix suggestions
 * must prefer semantic tokens, mark only exact matches as exact, list
 * both neighbours of a near miss, and never invent a token name.
 */
import { describe, expect, it } from "vitest";
import { SemanticDiffEngine } from "./semantic-diff.js";
import { TokenSuggestionService, tokenSuggestionKey } from "./token-suggestions.js";
import { resolveTokenAliases } from "../tokens/aliases.js";
import type { Component, DesignToken } from "../models/index.js";

function token(
  name: string,
  value: DesignToken["value"],
  category: DesignToken["category"],
  extras: Partial<DesignToken> = {},
): DesignToken {
  return {
    id: `json:${name}`,
    name,
    category,
    value,
    source: { type: "json", path: "tokens.json" },
    aliases: extras.aliases ?? [],
    usedBy: [],
    metadata: extras.metadata ?? {},
    scannedAt: new Date(),
    ...extras,
  };
}

function component(name: string, hardcodedValues: Component["metadata"]["hardcodedValues"]): Component {
  return {
    id: `react:src/${name}.tsx:${name}`,
    name,
    source: { type: "react", path: `src/${name}.tsx`, exportName: name },
    props: [],
    variants: [],
    tokens: [],
    dependencies: [],
    metadata: { hardcodedValues },
    scannedAt: new Date(),
  };
}

const palette = [
  token("color.green.6", { type: "color", hex: "#16a34a" }, "color", { metadata: { deprecated: true } }),
  token("color.orange.6", { type: "color", hex: "#ea580c" }, "color", { metadata: { deprecated: true } }),
  token("color.red.6", { type: "color", hex: "#dc2626" }, "color", { metadata: { deprecated: true } }),
  token("color.blue.6", { type: "color", hex: "#2563eb" }, "color", { metadata: { deprecated: true } }),
  token("color.gray.9", { type: "color", hex: "#1a1a18" }, "color", { metadata: { deprecated: true } }),
  token("color.gray.0", { type: "color", hex: "#fafaf8" }, "color", { metadata: { deprecated: true } }),
  token("feedback.success", { type: "color", hex: "{color.green.6}" }, "color"),
  token("feedback.warning", { type: "color", hex: "{color.orange.6}" }, "color"),
  token("feedback.error", { type: "color", hex: "{color.red.6}" }, "color"),
  token("surface.default", { type: "color", hex: "{color.gray.0}" }, "color"),
  token("action.primary", { type: "color", hex: "{color.blue.6}" }, "color"),
  token("spacing.md", { type: "spacing", value: 16, unit: "px" }, "spacing"),
  token("radius.sm", { type: "raw", value: "4px" }, "border"),
  token("radius.md", { type: "raw", value: "6px" }, "border"),
  token("typography.font-size.sm", { type: "raw", value: "14px" }, "typography"),
  token("typography.font-size.md", { type: "raw", value: "16px" }, "typography"),
];

describe("issue #19: prefer the semantic token a literal replaced", () => {
  it("resolves DTCG aliases so a semantic token holds the primitive hex", () => {
    const resolved = resolveTokenAliases(palette);
    const success = resolved.find((t) => t.name === "feedback.success")!;
    expect(success.value).toEqual({ type: "color", hex: "#16a34a" });
    expect(success.aliases).toContain("color.green.6");
  });

  it("suggests feedback.success rather than the primitive color.green.6", () => {
    const resolved = resolveTokenAliases(palette);
    const service = new TokenSuggestionService();
    const suggestions = service.findColorTokenSuggestions("#16a34a", resolved);
    expect(suggestions[0]!.suggestedToken).toBe("feedback.success");
    expect(suggestions.map((s) => s.suggestedToken)).toContain("color.green.6");
  });

  it("offers the semantic token on the drift signal for a replaced success colour", () => {
    const engine = new SemanticDiffEngine();
    const result = engine.analyzeComponents(
      [
        component("PresenceIndicator", [
          { type: "color", value: "#16a34a", property: "background", location: "line 14" },
        ]),
      ],
      { availableTokens: resolveTokenAliases(palette) },
    );
    const drift = result.drifts.find((d) => d.type === "hardcoded-value")!;
    expect(drift.details.tokenSuggestions).toEqual(["#16a34a → feedback.success"]);
  });
});

describe("issue #20: near misses are not exact matches", () => {
  const engine = new SemanticDiffEngine();
  const tokens = resolveTokenAliases(palette);

  it("does not offer color.blue.6 as a fix for #2563ec", () => {
    const result = engine.analyzeComponents(
      [
        component("ProbeNearMiss", [
          { type: "color", value: "#2563ec", property: "color", location: "line 9" },
          { type: "color", value: "#1a1a19", property: "background", location: "line 10" },
        ]),
      ],
      { availableTokens: tokens },
    );
    const drift = result.drifts.find((d) => d.type === "hardcoded-value" && d.message.includes("color"))!;
    expect(drift.details.tokenSuggestions ?? []).toEqual([]);
    const text = (drift.details.suggestions ?? []).join("\n");
    expect(text).toMatch(/#2563ec is close to action\.primary but not the same value/);
    expect(text).toMatch(/#1a1a19 is close to color\.gray\.9 but not the same value/);
    expect(text).not.toMatch(/#2563ec →/);
  });

  it("lists both radius neighbours of 5px and never invents --radius-5", () => {
    const result = engine.analyzeComponents(
      [
        component("ProbeNearMiss", [
          { type: "border", value: "5px", property: "borderRadius", location: "line 12" },
        ]),
      ],
      { availableTokens: tokens },
    );
    const drift = result.drifts.find((d) => d.type === "hardcoded-value")!;
    expect(drift).toBeDefined();
    const text = JSON.stringify(drift.details);
    expect(text).not.toContain("--radius-5");
    expect(text).toMatch(/radius\.sm/);
    expect(text).toMatch(/radius\.md/);
    expect(drift.details.tokenSuggestions ?? []).toEqual([]);
  });
});

describe("issue #21: off-scale font size names both neighbours", () => {
  it("reports 15px as close to font-size.sm (14) and md (16)", () => {
    const engine = new SemanticDiffEngine();
    const result = engine.analyzeComponents(
      [
        component("ProbeNearMiss", [
          { type: "fontSize", value: "15px", property: "fontSize", location: "line 11" },
        ]),
      ],
      { availableTokens: resolveTokenAliases(palette) },
    );
    const drift = result.drifts.find((d) => d.type === "hardcoded-value")!;
    const text = (drift.details.suggestions ?? []).join("\n");
    expect(text).toMatch(/typography\.font-size\.sm/);
    expect(text).toMatch(/typography\.font-size\.md/);
    expect(drift.details.tokenSuggestions ?? []).toEqual([]);
  });

  it("still offers an exact font-size token", () => {
    const service = new TokenSuggestionService();
    const map = service.generateTokenSuggestions(
      [{ type: "fontSize", value: "14px", property: "fontSize", location: "line 1" }],
      resolveTokenAliases(palette),
    );
    expect(map.get(tokenSuggestionKey("fontSize", "14px"))![0]!.suggestedToken).toBe("typography.font-size.sm");
  });
});
