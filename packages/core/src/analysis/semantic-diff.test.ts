// packages/core/src/analysis/semantic-diff.test.ts
import { describe, it, expect } from "vitest";
import { SemanticDiffEngine } from "./semantic-diff.js";
import { countHardcodedValues } from "../models/drift.js";
import type {
  Component,
  ComponentMetadata,
  DesignToken,
} from "../models/index.js";

describe("SemanticDiffEngine", () => {
  const engine = new SemanticDiffEngine();

  describe("checkFrameworkSprawl", () => {
    it("returns null for single framework", () => {
      const result = engine.checkFrameworkSprawl([
        { name: "react", version: "18.2.0" },
      ]);
      expect(result).toBeNull();
    });

    it("returns null for empty frameworks", () => {
      const result = engine.checkFrameworkSprawl([]);
      expect(result).toBeNull();
    });

    it("detects sprawl with two UI frameworks", () => {
      const result = engine.checkFrameworkSprawl([
        { name: "react", version: "18.2.0" },
        { name: "vue", version: "3.0.0" },
      ]);
      expect(result).not.toBeNull();
      expect(result?.type).toBe("framework-sprawl");
      expect(result?.severity).toBe("warning");
      expect(result?.message).toContain("2 UI frameworks");
    });

    it("ignores non-UI frameworks", () => {
      const result = engine.checkFrameworkSprawl([
        { name: "react", version: "18.2.0" },
        { name: "express", version: "4.0.0" },
      ]);
      expect(result).toBeNull();
    });

    it("detects sprawl with meta-frameworks", () => {
      const result = engine.checkFrameworkSprawl([
        { name: "nextjs", version: "14.0.0" },
        { name: "nuxt", version: "3.0.0" },
      ]);
      expect(result).not.toBeNull();
      expect(result?.message).toContain("nextjs");
      expect(result?.message).toContain("nuxt");
    });
  });

  describe("compareComponents", () => {
    it("matches components with exact names", () => {
      const source = [createMockComponent("Button", "react")];
      const target = [createMockComponent("Button", "figma")];

      const result = engine.compareComponents(source, target);

      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]!.matchType).toBe("exact");
      expect(result.matches[0]!.confidence).toBe(1);
      expect(result.orphanedSource).toHaveLength(0);
      expect(result.orphanedTarget).toHaveLength(0);
    });

    it("identifies orphaned source components", () => {
      const source = [
        createMockComponent("Button", "react"),
        createMockComponent("Card", "react"),
      ];
      const target = [createMockComponent("Button", "figma")];

      const result = engine.compareComponents(source, target);

      expect(result.orphanedSource).toHaveLength(1);
      expect(result.orphanedSource[0]!.name).toBe("Card");
    });

    it("identifies orphaned target components", () => {
      const source = [createMockComponent("Button", "react")];
      const target = [
        createMockComponent("Button", "figma"),
        createMockComponent("Modal", "figma"),
      ];

      const result = engine.compareComponents(source, target);

      expect(result.orphanedTarget).toHaveLength(1);
      expect(result.orphanedTarget[0]!.name).toBe("Modal");
    });

    it("generates drift signals for orphaned components", () => {
      const source = [createMockComponent("UniqueComponent", "react")];
      const target: Component[] = [];

      const result = engine.compareComponents(source, target);

      expect(result.drifts).toHaveLength(1);
      expect(result.drifts[0]!.type).toBe("orphaned-component");
    });

    it("only mentions Figma when the design source is Figma", () => {
      const code = [createMockComponent("Card", "react")];
      const figma = engine.compareComponents(code, [createMockComponent("Modal", "figma")]);
      const stories = engine.compareComponents(code, [createMockComponent("Modal", "storybook")]);
      const none = engine.compareComponents(code, []);

      const card = (r: typeof figma) => r.drifts.find((d) => d.message.includes('"Card"'))!;
      expect(card(figma).details.suggestions?.[0]).toContain("Figma");
      expect(card(stories).message).toContain("no match in Storybook");
      expect(card(stories).details.suggestions?.[0]).toBe("Add a story for this component or document it as an intentional deviation");
      expect(card(none).message).toContain("no match in the design source");
      for (const r of [stories, none]) {
        expect(JSON.stringify(r.drifts)).not.toContain("Figma");
      }
    });

    it("labels each unmatched design component by its own source", () => {
      const result = engine.compareComponents(
        [createMockComponent("Button", "react")],
        [createMockComponent("Button", "figma"), createMockComponent("Tooltip", "storybook")],
      );
      const tooltip = result.drifts.find((d) => d.message.includes('"Tooltip"'))!;
      expect(tooltip.message).toBe('Component "Tooltip" exists in Storybook but not implemented');
    });
  });

  describe("analyzeComponents", () => {
    describe("deprecated patterns", () => {
      it("detects deprecated components", () => {
        const components = [
          createMockComponentWithMetadata("OldButton", { deprecated: true }),
        ];

        const result = engine.analyzeComponents(components, {
          checkDeprecated: true,
        });

        expect(result.drifts).toHaveLength(1);
        expect(result.drifts[0]!.type).toBe("deprecated-pattern");
        expect(result.drifts[0]!.severity).toBe("warning");
      });

      it("includes deprecation reason in suggestions", () => {
        const components = [
          createMockComponentWithMetadata("OldButton", {
            deprecated: true,
            deprecationReason: "Use NewButton instead",
          }),
        ];

        const result = engine.analyzeComponents(components, {
          checkDeprecated: true,
        });

        expect(result.drifts[0]!.details.suggestions).toContain(
          "Use NewButton instead",
        );
      });
    });

    describe("hardcoded values", () => {
      it("detects hardcoded colors", () => {
        const components = [
          createMockComponentWithMetadata("Button", {
            hardcodedValues: [
              {
                type: "color",
                value: "#ff0000",
                property: "backgroundColor",
                location: "line 10",
              },
            ],
          }),
        ];

        const result = engine.analyzeComponents(components, {});

        const colorDrift = result.drifts.find(
          (d) => d.type === "hardcoded-value" && d.message.includes("color"),
        );
        expect(colorDrift).toBeDefined();
        expect(colorDrift?.severity).toBe("warning");
      });

      it("uses neutral off-token wording when no token list was supplied", () => {
        const components = [
          createMockComponentWithMetadata("Button", {
            hardcodedValues: [
              {
                type: "color",
                value: "#ff0000",
                property: "backgroundColor",
                location: "line 10",
              },
            ],
          }),
        ];
        const result = engine.analyzeComponents(components, {});
        const suggestions = result.drifts.find((d) => d.type === "hardcoded-value")?.details.suggestions ?? [];
        expect(suggestions.some((s) => s === "These colors are off-token")).toBe(true);
        expect(suggestions.some((s) => s.includes("no exact match in the system"))).toBe(false);
      });

      it("says no exact match only after a completed token lookup", () => {
        const components = [
          createMockComponentWithMetadata("Button", {
            hardcodedValues: [
              {
                type: "color",
                value: "#abcdef",
                property: "backgroundColor",
                location: "line 10",
              },
            ],
          }),
        ];
        const result = engine.analyzeComponents(components, {
          availableTokens: [createMockToken("--color-primary", "#0066cc", "css")],
        });
        const suggestions = result.drifts.find((d) => d.type === "hardcoded-value")?.details.suggestions ?? [];
        expect(suggestions.some((s) => s === "These colors are off-token; no exact match in the system")).toBe(true);
      });

      it("lists a value once per place it is written, so repeats count", () => {
        // Two <span style={{ color: "#123456" }}> in one component: the scanner
        // keeps one record (alsoAt holds the repeat); both are hardcoded values.
        const components = [
          createMockComponentWithMetadata("Status", {
            hardcodedValues: [
              { type: "color", value: "#123456", property: "color", location: "line 3", alsoAt: ["line 7"] },
              { type: "spacing", value: "13px", property: "padding", location: "line 3" },
            ],
          }),
        ];
        const result = engine.analyzeComponents(components, {});
        const colour = result.drifts.find((d) => d.type === "hardcoded-value" && d.message.includes("color"))!;
        expect(colour.details.affectedFiles).toEqual(["color: #123456 (line 3)", "color: #123456 (line 7)"]);
        // The message counts the same writes; the value list stays one per value.
        expect(colour.message).toBe('Component "Status" has 2 hardcoded colors: #123456');
        expect(countHardcodedValues(result.drifts.filter((d) => d.type === "hardcoded-value"))).toBe(3);
        // drift check lists rows from details.values: one per write, as counted.
        expect(colour.details.values?.map((v) => v.line)).toEqual([3, 7]);
      });

      it("does not flag artwork files or SVG paint (2026-09 audit)", () => {
        const logo = createMockComponentWithMetadata("BunLogoIcon", {
          hardcodedValues: [{ type: "color", value: "#fbf0df", property: "fill", location: "line 9" }],
        });
        logo.source = { type: "react", path: "apps/webapp/app/assets/icons/BunLogoIcon.tsx", exportName: "BunLogoIcon" } as Component["source"];
        const card = createMockComponentWithMetadata("Card", {
          hardcodedValues: [
            { type: "color", value: "#fbf0df", property: "fill", location: "line 4" },
            { type: "color", value: "#333333", property: "color", location: "line 5" },
          ],
        });
        const result = engine.analyzeComponents([logo, card], {});
        const colour = result.drifts.filter((d) => d.type === "hardcoded-value");
        expect(colour).toHaveLength(1);
        expect(colour[0]!.message).toContain("#333333");
        expect(colour[0]!.message).not.toContain("#fbf0df");
      });

      it("offers a token only for an exact value; a near miss is reported but not a fix", () => {
        const components = [
          createMockComponentWithMetadata("Badge", {
            hardcodedValues: [
              { type: "color", value: "#ff0000", property: "color", location: "line 3" },
              { type: "color", value: "#ef4444", property: "backgroundColor", location: "line 4" },
            ],
          }),
        ];
        const availableTokens = [
          createMockToken("--color-danger", "#ff0000", "css"),
          createMockToken("--color-peach", "#f04848", "css"),
        ];
        const result = engine.analyzeComponents(components, { availableTokens });
        const drift = result.drifts.find((d) => d.type === "hardcoded-value")!;
        expect(drift.details.tokenSuggestions).toEqual(["#ff0000 → --color-danger"]);
        expect(drift.details.suggestions!.some((s) => s.includes("#ef4444 is close to --color-peach but not the same value"))).toBe(true);
      });

      it("provides actionable token suggestions when tokens available", () => {
        const components = [
          createMockComponentWithMetadata("Button", {
            hardcodedValues: [
              {
                type: "color",
                value: "#ff0000",
                property: "backgroundColor",
                location: "line 10",
              },
              {
                type: "color",
                value: "#0066cc",
                property: "color",
                location: "line 15",
              },
            ],
          }),
        ];

        const availableTokens = [
          createMockToken("--color-danger", "#ff0000", "css"),
          createMockToken("--color-primary", "#0066cc", "css"),
          createMockToken("--color-secondary", "#666666", "css"),
        ];

        const result = engine.analyzeComponents(components, {
          availableTokens,
        });

        const colorDrift = result.drifts.find(
          (d) => d.type === "hardcoded-value" && d.message.includes("color"),
        );
        expect(colorDrift).toBeDefined();
        expect(colorDrift?.details.tokenSuggestions).toBeDefined();
        expect(colorDrift?.details.tokenSuggestions).toHaveLength(2);
        expect(colorDrift?.details.tokenSuggestions?.[0]).toContain(
          "--color-danger",
        );
        expect(colorDrift?.details.tokenSuggestions?.[1]).toContain(
          "--color-primary",
        );
      });
    });
  });

  describe("token suggestions", () => {
    it("finds exact color matches", () => {
      const tokens = [
        createMockToken("--color-red", "#ff0000", "css"),
        createMockToken("--color-blue", "#0000ff", "css"),
      ];

      const suggestions = engine.findColorTokenSuggestions("#ff0000", tokens);

      expect(suggestions).toHaveLength(1);
      expect(suggestions[0]?.suggestedToken).toBe("--color-red");
      expect(suggestions[0]?.confidence).toBe(1);
    });

    it("finds similar color matches", () => {
      const tokens = [
        createMockToken("--color-red", "#ff0000", "css"),
        createMockToken("--color-red-dark", "#cc0000", "css"),
      ];

      const suggestions = engine.findColorTokenSuggestions("#ee0000", tokens);

      expect(suggestions.length).toBeGreaterThan(0);
      // Should suggest #ff0000 as closer match
      expect(suggestions[0]?.confidence).toBeGreaterThan(0.9);
    });

    it("normalizes hex color formats", () => {
      const tokens = [createMockToken("--color-red", "#ff0000", "css")];

      // Test shorthand hex
      const shorthand = engine.findColorTokenSuggestions("#f00", tokens);
      expect(shorthand).toHaveLength(1);
      expect(shorthand[0]?.confidence).toBe(1);

      // Test rgb()
      const rgb = engine.findColorTokenSuggestions("rgb(255, 0, 0)", tokens);
      expect(rgb).toHaveLength(1);
      expect(rgb[0]?.confidence).toBe(1);
    });

    it("finds spacing token matches", () => {
      const tokens: DesignToken[] = [
        {
          id: "spacing:small",
          name: "--spacing-small",
          value: { type: "spacing", value: 8, unit: "px" },
          category: "spacing",
          source: { type: "css", path: "tokens.css" },
          aliases: [],
          usedBy: [],
          metadata: {},
          scannedAt: new Date(),
        },
        {
          id: "spacing:medium",
          name: "--spacing-medium",
          value: { type: "spacing", value: 16, unit: "px" },
          category: "spacing",
          source: { type: "css", path: "tokens.css" },
          aliases: [],
          usedBy: [],
          metadata: {},
          scannedAt: new Date(),
        },
      ];

      const suggestions = engine.findSpacingTokenSuggestions("16px", tokens);

      expect(suggestions).toHaveLength(1);
      expect(suggestions[0]?.suggestedToken).toBe("--spacing-medium");
      expect(suggestions[0]?.confidence).toBe(1);
    });
  });

  describe("compareTokens", () => {
    it("matches tokens with same names", () => {
      const source = [createMockToken("--primary-color", "#0066cc", "css")];
      const target = [createMockToken("--primary-color", "#0066cc", "figma")];

      const result = engine.compareTokens(source, target);

      expect(result.matches).toHaveLength(1);
      expect(result.drifts).toHaveLength(0);
    });

    it("detects value divergence", () => {
      const source = [createMockToken("--primary-color", "#0066cc", "css")];
      const target = [createMockToken("--primary-color", "#ff0000", "figma")];

      const result = engine.compareTokens(source, target);

      expect(result.matches).toHaveLength(1);
      expect(result.drifts).toHaveLength(1);
      expect(result.drifts[0]!.type).toBe("value-divergence");
    });

    it("identifies orphaned tokens", () => {
      const source = [
        createMockToken("--primary-color", "#0066cc", "css"),
        createMockToken("--secondary-color", "#666666", "css"),
      ];
      const target = [createMockToken("--primary-color", "#0066cc", "figma")];

      const result = engine.compareTokens(source, target);

      expect(result.orphanedSource).toHaveLength(1);
      expect(result.orphanedSource[0]!.name).toBe("--secondary-color");
    });
  });

  describe("performance", () => {
    it("handles large component sets efficiently", () => {
      // Create 500 source and 500 target components
      const sourceComponents: Component[] = [];
      const targetComponents: Component[] = [];

      for (let i = 0; i < 500; i++) {
        sourceComponents.push(createMockComponent(`Component${i}`, "react"));
        targetComponents.push(createMockComponent(`Component${i}`, "figma"));
      }

      // Add some unique components to test orphan detection
      for (let i = 500; i < 550; i++) {
        sourceComponents.push(createMockComponent(`UniqueSource${i}`, "react"));
        targetComponents.push(createMockComponent(`UniqueTarget${i}`, "figma"));
      }

      const startTime = performance.now();
      const result = engine.compareComponents(
        sourceComponents,
        targetComponents,
      );
      const endTime = performance.now();
      const duration = endTime - startTime;

      // Verify correctness
      expect(result.matches).toHaveLength(500);
      expect(result.orphanedSource).toHaveLength(50);
      expect(result.orphanedTarget).toHaveLength(50);

      // Performance assertion: should complete in under 500ms
      // With O(n²) this would take several seconds for 1000 components
      expect(duration).toBeLessThan(500);

      // Log performance for visibility
      console.log(
        `Performance: 550+550 components matched in ${duration.toFixed(2)}ms`,
      );
    });

    it("caches normalized names correctly", () => {
      // Create components with similar names to test caching
      const source = [
        createMockComponent("MyButton", "react"),
        createMockComponent("my-button", "react"),
        createMockComponent("my_button", "react"),
      ];
      const target = [createMockComponent("mybutton", "figma")];

      const result = engine.compareComponents(source, target);

      // All three should match the same target (first one wins)
      expect(result.matches).toHaveLength(1);
      expect(result.matches[0]!.source.name).toBe("MyButton");
    });
  });

  describe("duplicate detection", () => {
    it("does NOT flag compound components as duplicates (Button vs ButtonGroup)", () => {
      const components = [
        createMockComponent("Button", "react"),
        createMockComponent("ButtonGroup", "react"),
      ];

      // Analyze should not produce duplicate warnings for compound components
      const result = engine.analyzeComponents(components, {
        checkNaming: true,
      });

      // Filter for naming-inconsistency drift signals about potential duplicates
      const duplicateDrifts = result.drifts.filter(
        (d) =>
          d.type === "naming-inconsistency" &&
          d.message.toLowerCase().includes("duplicate"),
      );

      expect(duplicateDrifts).toHaveLength(0);
    });

    it("does NOT flag Card vs CardHeader/CardBody/CardFooter as duplicates", () => {
      const components = [
        createMockComponent("Card", "react"),
        createMockComponent("CardHeader", "react"),
        createMockComponent("CardBody", "react"),
        createMockComponent("CardFooter", "react"),
      ];

      const result = engine.analyzeComponents(components, {
        checkNaming: true,
      });

      const duplicateDrifts = result.drifts.filter(
        (d) =>
          d.type === "naming-inconsistency" &&
          d.message.toLowerCase().includes("duplicate"),
      );

      expect(duplicateDrifts).toHaveLength(0);
    });

    it("does NOT flag Modal vs ModalTrigger/ModalContent/ModalOverlay as duplicates", () => {
      const components = [
        createMockComponent("Modal", "react"),
        createMockComponent("ModalTrigger", "react"),
        createMockComponent("ModalContent", "react"),
        createMockComponent("ModalOverlay", "react"),
      ];

      const result = engine.analyzeComponents(components, {
        checkNaming: true,
      });

      const duplicateDrifts = result.drifts.filter(
        (d) =>
          d.type === "naming-inconsistency" &&
          d.message.toLowerCase().includes("duplicate"),
      );

      expect(duplicateDrifts).toHaveLength(0);
    });

    it("DOES flag version duplicates like Button vs ButtonNew", () => {
      const components = [
        createMockComponent("Button", "react"),
        createMockComponent("ButtonNew", "react"),
      ];

      const result = engine.analyzeComponents(components, {
        checkNaming: true,
      });

      const duplicateDrifts = result.drifts.filter(
        (d) =>
          d.type === "naming-inconsistency" &&
          d.message.toLowerCase().includes("duplicate"),
      );

      expect(duplicateDrifts.length).toBeGreaterThan(0);
    });

    it("DOES flag legacy duplicates like Card vs CardLegacy", () => {
      const components = [
        createMockComponent("Card", "react"),
        createMockComponent("CardLegacy", "react"),
      ];

      const result = engine.analyzeComponents(components, {
        checkNaming: true,
      });

      const duplicateDrifts = result.drifts.filter(
        (d) =>
          d.type === "naming-inconsistency" &&
          d.message.toLowerCase().includes("duplicate"),
      );

      expect(duplicateDrifts.length).toBeGreaterThan(0);
    });

    it("DOES flag versioned duplicates like Input vs InputV2", () => {
      const components = [
        createMockComponent("Input", "react"),
        createMockComponent("InputV2", "react"),
      ];

      const result = engine.analyzeComponents(components, {
        checkNaming: true,
      });

      const duplicateDrifts = result.drifts.filter(
        (d) =>
          d.type === "naming-inconsistency" &&
          d.message.toLowerCase().includes("duplicate"),
      );

      expect(duplicateDrifts.length).toBeGreaterThan(0);
    });

    it("does NOT flag unrelated components with similar prefixes", () => {
      const components = [
        createMockComponent("Tab", "react"),
        createMockComponent("Table", "react"),
        createMockComponent("Tabs", "react"),
      ];

      const result = engine.analyzeComponents(components, {
        checkNaming: true,
      });

      const duplicateDrifts = result.drifts.filter(
        (d) =>
          d.type === "naming-inconsistency" &&
          d.message.toLowerCase().includes("duplicate"),
      );

      expect(duplicateDrifts).toHaveLength(0);
    });
  });

  describe("accessibility-conflict", () => {
    it("detects accessibility issues on interactive components without aria-label or children", () => {
      const component: Component = {
        ...createMockComponent("Button", "react"),
        props: [], // No children or aria-label props
        metadata: {
          accessibility: {
            issues: ["Missing accessible label for interactive element"],
          },
        },
      };

      const result = engine.analyzeComponents([component], {
        checkAccessibility: true,
      });

      const a11yDrifts = result.drifts.filter(
        (d) => d.type === "accessibility-conflict",
      );
      expect(a11yDrifts).toHaveLength(1);
      expect(a11yDrifts[0]!.severity).toBe("critical");
      expect(a11yDrifts[0]!.message).toContain("accessibility issues");
    });

    it("does not flag interactive components that have aria-label prop", () => {
      const component: Component = {
        ...createMockComponent("Button", "react"),
        props: [
          {
            name: "aria-label",
            type: "string",
            required: false,
          },
        ],
        metadata: {
          accessibility: {
            issues: ["Missing accessible label for interactive element"],
          },
        },
      };

      const result = engine.analyzeComponents([component], {
        checkAccessibility: true,
      });

      const a11yDrifts = result.drifts.filter(
        (d) => d.type === "accessibility-conflict",
      );
      expect(a11yDrifts).toHaveLength(0);
    });

    it("does not flag interactive components that have children prop", () => {
      const component: Component = {
        ...createMockComponent("Button", "react"),
        props: [
          {
            name: "children",
            type: "ReactNode",
            required: false,
          },
        ],
        metadata: {
          accessibility: {
            issues: ["Missing accessible label for interactive element"],
          },
        },
      };

      const result = engine.analyzeComponents([component], {
        checkAccessibility: true,
      });

      const a11yDrifts = result.drifts.filter(
        (d) => d.type === "accessibility-conflict",
      );
      expect(a11yDrifts).toHaveLength(0);
    });

    it("skips accessibility checks when checkAccessibility is false", () => {
      const component: Component = {
        ...createMockComponent("Button", "react"),
        props: [],
        metadata: {
          accessibility: {
            issues: ["Missing accessible label for interactive element"],
          },
        },
      };

      const result = engine.analyzeComponents([component], {
        checkAccessibility: false,
      });

      const a11yDrifts = result.drifts.filter(
        (d) => d.type === "accessibility-conflict",
      );
      expect(a11yDrifts).toHaveLength(0);
    });

    it("skips accessibility checks when checkAccessibility is undefined", () => {
      const component: Component = {
        ...createMockComponent("Button", "react"),
        props: [],
        metadata: {
          accessibility: {
            issues: ["Missing accessible label for interactive element"],
          },
        },
      };

      const result = engine.analyzeComponents([component], {});

      const a11yDrifts = result.drifts.filter(
        (d) => d.type === "accessibility-conflict",
      );
      expect(a11yDrifts).toHaveLength(0);
    });
  });

  describe("checkColorContrast", () => {
    it("detects insufficient color contrast", () => {
      const component = createMockComponentWithMetadata("Button", {
        hardcodedValues: [
          {
            type: "color",
            value: "#777",
            property: "color",
            location: "Button.tsx:10",
            elements: ["el@1"],
          },
          {
            type: "color",
            value: "#999",
            property: "background-color",
            location: "Button.tsx:11",
            elements: ["el@1"],
          },
        ],
      });

      const result = engine.analyzeComponents([component], {
        checkAccessibility: true,
      });

      const contrastDrifts = result.drifts.filter(
        (d) => d.type === "color-contrast",
      );
      expect(contrastDrifts.length).toBeGreaterThan(0);
      expect(contrastDrifts[0]!.severity).toBe("critical");
      expect(contrastDrifts[0]!.message).toContain("insufficient color contrast");
    });

    it("does not pair colours set on different elements", () => {
      // twenty: #888 text on one span, #fafafa background on a sibling link.
      const component = createMockComponentWithMetadata("MainPage", {
        hardcodedValues: [
          { type: "color", value: "#888", property: "color", location: "line 10", elements: ["el@1"] },
          { type: "color", value: "#fafafa", property: "background", location: "line 20", elements: ["el@2"] },
          { type: "color", value: "#333", property: "color", location: "line 19", elements: ["el@2"] },
        ],
      });
      const result = engine.analyzeComponents([component], { checkAccessibility: true });
      expect(result.drifts.filter((d) => d.type === "color-contrast")).toHaveLength(0);
    });

    it("skips contrast in stories, like other value checks", () => {
      const component = createMockComponentWithMetadata("Showcase", {
        hardcodedValues: [
          { type: "color", value: "#2b6cb0", property: "color", location: "line 55", elements: ["el@1"] },
          { type: "color", value: "#bee3f8", property: "backgroundColor", location: "line 54", elements: ["el@1"] },
        ],
      });
      (component.source as { path: string }).path = "src/__stories__/showcase/lifecycle.tsx";
      const result = engine.analyzeComponents([component], { checkAccessibility: true });
      expect(result.drifts.filter((d) => d.type === "color-contrast")).toHaveLength(0);
    });

    it("pairs a camelCase backgroundColor with text on the same element", () => {
      const component = createMockComponentWithMetadata("Badge", {
        hardcodedValues: [
          { type: "color", value: "#999", property: "color", location: "line 3", elements: ["el@1"] },
          { type: "color", value: "#aaa", property: "backgroundColor", location: "line 3", elements: ["el@1"] },
        ],
      });
      const result = engine.analyzeComponents([component], { checkAccessibility: true });
      expect(result.drifts.filter((d) => d.type === "color-contrast")).toHaveLength(1);
    });

    it("does not flag sufficient color contrast", () => {
      const component = createMockComponentWithMetadata("Button", {
        hardcodedValues: [
          {
            type: "color",
            value: "#000",
            property: "color",
            location: "Button.tsx:10",
          },
          {
            type: "color",
            value: "#fff",
            property: "background-color",
            location: "Button.tsx:11",
          },
        ],
      });

      const result = engine.analyzeComponents([component], {
        checkAccessibility: true,
      });

      const contrastDrifts = result.drifts.filter(
        (d) => d.type === "color-contrast",
      );
      expect(contrastDrifts).toHaveLength(0);
    });

    it("skips contrast check when accessibility checking is disabled", () => {
      const component = createMockComponentWithMetadata("Button", {
        hardcodedValues: [
          {
            type: "color",
            value: "#777",
            property: "color",
            location: "Button.tsx:10",
          },
          {
            type: "color",
            value: "#999",
            property: "background-color",
            location: "Button.tsx:11",
          },
        ],
      });

      const result = engine.analyzeComponents([component], {
        checkAccessibility: false,
      });

      const contrastDrifts = result.drifts.filter(
        (d) => d.type === "color-contrast",
      );
      expect(contrastDrifts).toHaveLength(0);
    });
  });

  describe("missing-documentation", () => {
    it("flags components without documentation when there is partial adoption", () => {
      const undocumented = createMockComponent("Button", "react");
      undocumented.metadata.documentation = undefined;

      const documented = createMockComponent("Card", "react");
      documented.metadata.documentation = "A card container component";

      const result = engine.analyzeComponents([undocumented, documented], {
        checkDocumentation: true,
      });

      const docDrifts = result.drifts.filter(
        (d) => d.type === "missing-documentation",
      );
      expect(docDrifts.length).toBeGreaterThan(0);
      expect(docDrifts[0]!.severity).toBe("info");
      expect(docDrifts[0]!.message).toContain("Button");
    });

    it("does not flag when no components have documentation (no adoption)", () => {
      const comp1 = createMockComponent("Button", "react");
      comp1.metadata.documentation = undefined;
      const comp2 = createMockComponent("Card", "react");
      comp2.metadata.documentation = undefined;

      const result = engine.analyzeComponents([comp1, comp2], {
        checkDocumentation: true,
      });

      const docDrifts = result.drifts.filter(
        (d) => d.type === "missing-documentation",
      );
      expect(docDrifts).toHaveLength(0);
    });

    it("does not flag components with documentation", () => {
      const comp = createMockComponent("Button", "react");
      comp.metadata.documentation = "A primary action button component";

      const result = engine.analyzeComponents([comp], {
        checkDocumentation: true,
      });

      const docDrifts = result.drifts.filter(
        (d) => d.type === "missing-documentation",
      );
      expect(docDrifts).toHaveLength(0);
    });

    it("skips documentation check when flag is false", () => {
      const comp = createMockComponent("Button", "react");
      comp.metadata.documentation = undefined;

      const result = engine.analyzeComponents([comp], {
        checkDocumentation: false,
      });

      const docDrifts = result.drifts.filter(
        (d) => d.type === "missing-documentation",
      );
      expect(docDrifts).toHaveLength(0);
    });
  });

  describe("checkUnusedComponents", () => {
    it("detects unused components", () => {
      const components = [
        createMockComponent("Button", "react"),
        createMockComponent("Card", "react"),
      ];

      const usageMap = new Map([
        ["react:Button", 5], // Button is used 5 times
        ["react:Card", 0], // Card is never used
      ]);

      const drifts = engine.checkUnusedComponents(components, usageMap);

      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.type).toBe("unused-component");
      expect(drifts[0]!.severity).toBe("warning");
      expect(drifts[0]!.message).toContain("Card");
      expect(drifts[0]!.message).toContain("never used");
    });

    it("does not flag used components", () => {
      const components = [
        createMockComponent("Button", "react"),
        createMockComponent("Card", "react"),
      ];

      const usageMap = new Map([
        ["react:Button", 5],
        ["react:Card", 3],
      ]);

      const drifts = engine.checkUnusedComponents(components, usageMap);

      expect(drifts).toHaveLength(0);
    });

    it("checks usage by component name if id not found", () => {
      const components = [createMockComponent("Button", "react")];

      const usageMap = new Map([
        ["Button", 5], // Usage tracked by name instead of ID
      ]);

      const drifts = engine.checkUnusedComponents(components, usageMap);

      expect(drifts).toHaveLength(0);
    });

    it("flags components not in the usage map (no references found)", () => {
      const comp = createMockComponent("NewComp", "react");
      const usageMap = new Map<string, number>();
      const drifts = engine.checkUnusedComponents([comp], usageMap);
      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.type).toBe("unused-component");
    });
  });

  describe("checkUnusedTokens", () => {
    it("detects unused tokens", () => {
      const tokens = [
        createMockToken("primary", "#3b82f6", "css"),
        createMockToken("secondary", "#6b7280", "css"),
      ];

      const usageMap = new Map([
        ["css:primary", 10], // primary is used
        ["css:secondary", 0], // secondary is never used
      ]);

      const drifts = engine.checkUnusedTokens(tokens, usageMap);

      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.type).toBe("unused-token");
      expect(drifts[0]!.severity).toBe("info");
      expect(drifts[0]!.message).toContain("secondary");
      expect(drifts[0]!.message).toContain("never used");
    });

    it("does not flag used tokens", () => {
      const tokens = [
        createMockToken("primary", "#3b82f6", "css"),
        createMockToken("secondary", "#6b7280", "css"),
      ];

      const usageMap = new Map([
        ["css:primary", 10],
        ["css:secondary", 5],
      ]);

      const drifts = engine.checkUnusedTokens(tokens, usageMap);

      expect(drifts).toHaveLength(0);
    });

    it("checks usage by token name if id not found", () => {
      const tokens = [createMockToken("primary", "#3b82f6", "css")];

      const usageMap = new Map([
        ["primary", 10], // Usage tracked by name instead of ID
      ]);

      const drifts = engine.checkUnusedTokens(tokens, usageMap);

      expect(drifts).toHaveLength(0);
    });

    it("flags tokens not in the usage map (no references found)", () => {
      const token = createMockToken("color-primary", "#ff0000", "css");
      const usageMap = new Map<string, number>();
      const drifts = engine.checkUnusedTokens([token], usageMap);
      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.type).toBe("unused-token");
    });
  });

  describe("checkUnusedTokens prefix matching", () => {
    it("matches token usage when map key lacks -- prefix", () => {
      const tokens = [
        createMockToken("--primary-color", "#0066cc", "css"),
      ];
      // Usage map has key WITHOUT -- prefix (as collectUsages captures)
      const usageMap = new Map([["primary-color", 3]]);
      const drifts = engine.checkUnusedTokens(tokens, usageMap);
      expect(drifts).toHaveLength(0); // Should NOT flag as unused
    });

    it("matches token usage when map key has -- prefix", () => {
      const tokens = [
        createMockToken("--primary-color", "#0066cc", "css"),
      ];
      const usageMap = new Map([["--primary-color", 3]]);
      const drifts = engine.checkUnusedTokens(tokens, usageMap);
      expect(drifts).toHaveLength(0);
    });

    it("matches SCSS token when map key lacks $ prefix", () => {
      const tokens = [
        createMockToken("$primary-color", "#0066cc", "css"),
      ];
      const usageMap = new Map([["primary-color", 3]]);
      const drifts = engine.checkUnusedTokens(tokens, usageMap);
      expect(drifts).toHaveLength(0);
    });

    it("flags truly unused token", () => {
      const tokens = [
        createMockToken("--unused-color", "#999999", "css"),
      ];
      const usageMap = new Map([["primary-color", 3]]);
      const drifts = engine.checkUnusedTokens(tokens, usageMap);
      expect(drifts).toHaveLength(1);
      expect(drifts[0]!.type).toBe("unused-token");
    });

    it("matches Tailwind token usage when usage map key omits tw- prefix", () => {
      const tokens = [
        createMockToken("tw-surface", "#111111", "css"),
      ];
      const usageMap = new Map([["surface", 2]]);
      const drifts = engine.checkUnusedTokens(tokens, usageMap);
      expect(drifts).toHaveLength(0);
    });

    it("matches Tailwind dark token usage when usage map key omits tw-/dark suffix", () => {
      const tokens = [
        createMockToken("tw-surface-dark", "#000000", "css"),
      ];
      const usageMap = new Map([["surface", 1]]);
      const drifts = engine.checkUnusedTokens(tokens, usageMap);
      expect(drifts).toHaveLength(0);
    });

    it("matches Tailwind color-prefixed token usage when usage map key is semantic class name", () => {
      const tokens = [
        createMockToken("tw-color-surface", "#111111", "css"),
      ];
      const usageMap = new Map([["surface", 4]]);
      const drifts = engine.checkUnusedTokens(tokens, usageMap);
      expect(drifts).toHaveLength(0);
    });

    it("matches token usage through aliases", () => {
      const token = createMockToken("tw-color-surface", "#111111", "css");
      token.aliases = ["color-surface", "surface"];
      const usageMap = new Map([["surface", 2]]);
      const drifts = engine.checkUnusedTokens([token], usageMap);
      expect(drifts).toHaveLength(0);
    });
  });
});

// Helper functions

function createMockComponent(name: string, type: "react" | "figma" | "storybook"): Component {
  const source =
    type === "react"
      ? { type: "react" as const, path: `src/${name}.tsx`, exportName: name }
      : type === "figma"
        ? { type: "figma" as const, fileKey: "abc", nodeId: "1:1" }
        : { type: "storybook" as const, storyId: `${name.toLowerCase()}--default`, kind: name };

  return {
    id: `${type}:${name}`,
    name,
    source,
    props: [],
    variants: [],
    tokens: [],
    dependencies: [],
    metadata: {},
    scannedAt: new Date(),
  };
}

function createMockComponentWithMetadata(
  name: string,
  metadata: Partial<ComponentMetadata>,
): Component {
  return {
    ...createMockComponent(name, "react"),
    metadata,
  };
}

function createMockToken(
  name: string,
  hexValue: string,
  type: "css" | "figma",
): DesignToken {
  const source =
    type === "css"
      ? { type: "css" as const, path: "tokens.css" }
      : { type: "figma" as const, fileKey: "abc" };

  return {
    id: `${type}:${name}`,
    name,
    value: { type: "color" as const, hex: hexValue },
    category: "color",
    source,
    aliases: [],
    usedBy: [],
    metadata: {},
    scannedAt: new Date(),
  };
}
