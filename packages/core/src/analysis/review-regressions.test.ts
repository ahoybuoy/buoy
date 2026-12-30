/**
 * Regression tests for the independent review of PR #57.
 */
import { describe, expect, it } from "vitest";
import { parseTokenFile } from "../tokens/parser.js";
import { isDesignDeclaration } from "./design-value-rules.js";
import { resolveTokenAliases, compareTokenPreference, isPrimitiveTokenName } from "../tokens/aliases.js";
import { sizeNeighbors, TokenSuggestionService, tokenSuggestionKey } from "./token-suggestions.js";
import { SemanticDiffEngine } from "./semantic-diff.js";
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

function component(hardcodedValues: Component["metadata"]["hardcodedValues"]): Component {
  return {
    id: "react:src/A.tsx:A",
    name: "A",
    source: { type: "react", path: "src/A.tsx", exportName: "A" },
    props: [],
    variants: [],
    tokens: [],
    dependencies: [],
    metadata: { hardcodedValues },
    scannedAt: new Date(),
  };
}

describe("H3: buoy compare keeps DTCG aliases until they resolve", () => {
  it("resolves spacing aliases and camelCase colour aliases", () => {
    const parsed = parseTokenFile(JSON.stringify({
      spacing: {
        md: { $value: "16px", $type: "dimension" },
        card: { $value: "{spacing.md}", $type: "dimension" },
      },
      color: { brandPrimary: { $value: "#2563eb", $type: "color" } },
      action: { primary: { $value: "{color.brandPrimary}", $type: "color" } },
    }));
    const resolved = resolveTokenAliases(parsed);
    expect(resolved.find((t) => t.name === "spacing.card")?.value).toEqual({ type: "spacing", value: 16, unit: "px" });
    expect(resolved.find((t) => t.name === "action.primary")?.value).toEqual({ type: "color", hex: "#2563eb" });
  });
});

describe("M1 and L2: generated CSS twins and prefixed primitives", () => {
  it("does not let a prefixed primitive twin outrank a semantic token", () => {
    const semantic = token("feedback.success", { type: "color", hex: "#16a34a" }, "color");
    const twin = token("--acme-color-green-6", { type: "color", hex: "#16a34a" }, "color", {
      aliases: ["color.green.6"],
      metadata: { generatedCssVariable: true },
    });
    expect(isPrimitiveTokenName("--acme-color-green-6")).toBe(true);
    expect(isPrimitiveTokenName("--cds-color-green-6")).toBe(true);
    expect(isPrimitiveTokenName("feedback.color.success")).toBe(false);
    expect(compareTokenPreference(semantic, twin)).toBeLessThan(0);
    const nested = token("feedback.color.success", { type: "color", hex: "#16a34a" }, "color", { aliases: ["color.green"] });
    const palette = token("color.green", { type: "color", hex: "#16a34a" }, "color");
    expect(compareTokenPreference(nested, palette)).toBeLessThan(0);
  });
});

describe("M2: size neighbours stay near the value", () => {
  const scale = [
    token("spacing.xl", { type: "spacing", value: 64, unit: "px" }, "spacing"),
    token("radius.sm", { type: "raw", value: "4px" }, "border"),
    token("radius.md", { type: "raw", value: "6px" }, "border"),
    token("radius.b", { type: "raw", value: "4px" }, "border"),
    token("radius.a", { type: "raw", value: "4px" }, "border"),
  ];

  it("does not call an out-of-range size a value between scale steps", () => {
    const engine = new SemanticDiffEngine();
    const far = engine.analyzeComponents(
      [component([{ type: "spacing", value: "500px", property: "margin", location: "line 1" }])],
      { availableTokens: scale },
    );
    const text = JSON.stringify(far.drifts[0]?.details.suggestions ?? []);
    expect(text).not.toMatch(/sits between/);
    expect(sizeNeighbors("2px", scale, "radius")).toEqual([]);
  });

  it("breaks equal-step ties by token preference, not input order", () => {
    const neighbors = sizeNeighbors("5px", scale, "radius");
    expect(neighbors.map((n) => n.suggestedToken)).toEqual(["radius.a", "radius.md"]);
  });

  it("ignores a theme-varying token when naming neighbours", () => {
    const neighbors = sizeNeighbors("10px", [
      token("spacing.xl", { type: "spacing", value: 64, unit: "px" }, "spacing"),
      token("--gap", { type: "spacing", value: 8, unit: "px" }, "spacing", {
        metadata: { alternateValues: [{ type: "spacing", value: 12, unit: "px" }] },
      }),
    ], "spacing");
    expect(neighbors.map((n) => n.suggestedToken)).not.toContain("--gap");
  });
});

describe("file-scoped alias targets", () => {
  it("resolves an alias against the token in the same file", () => {
    const light = token("color.base", { type: "color", hex: "#ffffff" }, "color", { id: "json:tokens/a-light.json:color.base", source: { type: "json", path: "tokens/a-light.json" } });
    const lightAlias = token("action.primary", { type: "raw", value: "{color.base}" }, "color", { id: "json:tokens/a-light.json:action.primary", source: { type: "json", path: "tokens/a-light.json" } });
    const dark = token("color.base", { type: "color", hex: "#000000" }, "color", { id: "json:tokens/b-dark.json:color.base", source: { type: "json", path: "tokens/b-dark.json" } });
    const darkAlias = token("action.primary", { type: "raw", value: "{color.base}" }, "color", { id: "json:tokens/b-dark.json:action.primary", source: { type: "json", path: "tokens/b-dark.json" } });
    const resolved = resolveTokenAliases([light, lightAlias, dark, darkAlias]);
    expect(resolved.find((t) => t.id === lightAlias.id)?.value).toEqual({ type: "color", hex: "#ffffff" });
    expect(resolved.find((t) => t.id === darkAlias.id)?.value).toEqual({ type: "color", hex: "#000000" });
  });
});

describe("pill radius exemption includes rounded", () => {
  it("drops rounded={9999} and keeps rounded={5}", () => {
    expect(isDesignDeclaration("rounded", "9999px")).toBe(false);
    expect(isDesignDeclaration("rounded", "5px")).toBe(true);
  });
});

describe("M4: border width is not a radius", () => {
  it("does not suggest a radius token for bd={2}", () => {
    const suggestions = new TokenSuggestionService().generateTokenSuggestions(
      [{ type: "border", value: "2px", property: "bd", location: "line 1" }],
      [token("radius.sm", { type: "raw", value: "2px" }, "border")],
    );
    expect(suggestions.get(tokenSuggestionKey("bd", "2px")) ?? []).toEqual([]);
  });
});
