import { describe, expect, it } from "vitest";
import {
  formatVocabularyAnnotation,
  vocabularyKindForAnnotation,
  formatVocabularyFix,
  formatVocabularyFixFromAnnotation,
  formatVocabularyFixIntro,
  formatVocabularyFixMarkdown,
  inferVocabularyKind,
  parseVocabularyAnnotation,
  propertyVocabularyKind,
  vocabularyKind,
} from "./vocabulary.js";

describe("vocabularyKind", () => {
  it("normalizes signal types, fix types, and categories", () => {
    expect(vocabularyKind("spacing-value")).toBe("spacing");
    expect(vocabularyKind("hardcoded-spacing")).toBe("spacing");
    expect(vocabularyKind("font-size")).toBe("type");
    expect(vocabularyKind("typography")).toBe("type");
    expect(vocabularyKind("radius-value")).toBe("radius");
    expect(vocabularyKind("color")).toBe("color");
  });
});

describe("formatVocabularyFix", () => {
  it("annotates an exact spacing substitution in design language", () => {
    expect(
      formatVocabularyFix({
        kind: "spacing",
        current: "17px",
        token: "spacing.4",
      }),
    ).toBe("Harmonize this spacing to the scale: 17px → spacing.4");
  });

  it("annotates an exact color substitution, including a CSS variable ref", () => {
    expect(
      formatVocabularyFix({
        kind: "color",
        current: "#3b82f6",
        token: "var(--color-primary)",
      }),
    ).toBe("Harmonize this color to the token: #3b82f6 → var(--color-primary)");
  });

  it("says the value is off-token when no exact match exists", () => {
    expect(formatVocabularyFix({ kind: "spacing", current: "13px" })).toBe(
      "This spacing is off-token: 13px (no exact match in the system)",
    );
  });

  it("uses type-scale language for font sizes", () => {
    expect(
      formatVocabularyFix({
        kind: "font-size",
        current: "19px",
        token: "font-size.md",
      }),
    ).toBe("Harmonize this type size to the scale: 19px → font-size.md");
  });
});

describe("formatVocabularyFixMarkdown", () => {
  it("wraps both values in backticks for PR comments", () => {
    expect(
      formatVocabularyFixMarkdown({
        kind: "spacing",
        current: "17px",
        token: "spacing.4",
      }),
    ).toBe("Harmonize this spacing to the scale: `17px` → `spacing.4`");
  });
});

describe("formatVocabularyFixFromAnnotation", () => {
  it("rephrases a stored value → token annotation", () => {
    expect(
      formatVocabularyFixFromAnnotation("#ff0000 → --color-danger", "color"),
    ).toBe("Harmonize this color to the token: #ff0000 → --color-danger");
  });

  it("ignores trailing confidence text in the annotation", () => {
    expect(
      formatVocabularyFixFromAnnotation(
        "#3b82f6 → --color-primary (92% match)",
        "color",
      ),
    ).toBe("Harmonize this color to the token: #3b82f6 → --color-primary");
  });
});

describe("formatVocabularyAnnotation and intro", () => {
  it("formats the bare substitution", () => {
    expect(formatVocabularyAnnotation("17px", "spacing.4")).toBe(
      "17px → spacing.4",
    );
  });

  it("chooses singular or plural intro copy", () => {
    expect(formatVocabularyFixIntro("color", 1)).toBe(
      "Harmonize this color to the token",
    );
    expect(formatVocabularyFixIntro("color", 2)).toBe(
      "Harmonize these colors to the tokens",
    );
    expect(formatVocabularyFixIntro("spacing", 3)).toBe(
      "Harmonize these spacing values to the scale",
    );
  });
});

describe("inferVocabularyKind", () => {
  it("keeps specific types", () => {
    expect(inferVocabularyKind({ type: "hardcoded-spacing" })).toBe("spacing");
  });

  it("reads color vs spacing from a generic hardcoded-value message", () => {
    expect(
      inferVocabularyKind({
        type: "hardcoded-value",
        message: 'Component "Card" has 1 hardcoded color: #fff',
      }),
    ).toBe("color");
    expect(
      inferVocabularyKind({
        type: "hardcoded-value",
        message: 'Component "Card" has 1 hardcoded size value: 17px',
      }),
    ).toBe("spacing");
  });

  it("does not take category words from the component name", () => {
    expect(
      inferVocabularyKind({
        type: "hardcoded-value",
        message: 'Component "RadiusCard" has 1 hardcoded color: #fff',
        current: "#fff",
      }),
    ).toBe("color");
    expect(
      inferVocabularyKind({
        type: "hardcoded-value",
        message: 'Component "PaddingCard" has 1 hardcoded color: #fff',
        current: "#fff",
      }),
    ).toBe("color");
    expect(
      inferVocabularyKind({
        type: "hardcoded-value",
        message: 'Component "SpacingCard" has 1 hardcoded color: #fff',
        current: "#fff",
      }),
    ).toBe("color");
    expect(
      inferVocabularyKind({
        type: "hardcoded-value",
        message: 'Component "colorPicker" has 1 hardcoded size value: 17px',
        current: "17px",
      }),
    ).toBe("spacing");
    expect(
      inferVocabularyKind({
        type: "hardcoded-radius",
        message: 'Component "Card" has a hardcoded radius: 8px',
      }),
    ).toBe("radius");
    expect(
      inferVocabularyKind({
        type: "hardcoded-value",
        message: "Off-system spacing in layout: 17px",
        current: "17px",
      }),
    ).toBe("spacing");
  });
});

describe("vocabularyKindForAnnotation", () => {
  const drift = {
    type: "hardcoded-value",
    message: "Hardcoded colour / spacing / font size in a.css: #fff, 16px, 14px.",
    details: {
      values: [
        { property: "colour", value: "#fff", token: "var(--surface)" },
        { property: "spacing", value: "16px", token: "var(--space-4)" },
        { property: "font size", value: "14px", token: "var(--text-sm)" },
      ],
    },
  };

  it("takes each value's own property from a grouped finding", () => {
    expect(vocabularyKindForAnnotation(drift, "#fff → var(--surface)")).toBe("color");
    expect(vocabularyKindForAnnotation(drift, "16px → var(--space-4)")).toBe("spacing");
    expect(vocabularyKindForAnnotation(drift, "14px → var(--text-sm)")).toBe("type");
  });

  it("falls back to the message when no value matches", () => {
    expect(
      vocabularyKindForAnnotation({ type: "hardcoded-value", message: "Hardcoded color #abc" }, "#abc → var(--a)"),
    ).toBe("color");
  });
});

// CodeRabbit on #46: React findings keep the raw style key (backgroundColor,
// padding, fontSize) in details.values, so those must map to kinds too.
describe("vocabularyKindForAnnotation with component style keys", () => {
  const drift = {
    type: "hardcoded-value",
    message: 'Component "Card" has 4 hardcoded values',
    details: {
      values: [
        { property: "backgroundColor", value: "#fff", token: "var(--surface)" },
        { property: "padding", value: "16px", token: "var(--space-4)" },
        { property: "fontSize", value: "14px", token: "var(--text-sm)" },
        { property: "borderRadius", value: "8px", token: "var(--radius-md)" },
        { property: "background-color", value: "#000", token: "var(--ink)" },
        { property: "marginTop", value: "4px", token: "var(--space-1)" },
      ],
    },
  };

  it.each([
    ["#fff → var(--surface)", "color"],
    ["16px → var(--space-4)", "spacing"],
    ["14px → var(--text-sm)", "type"],
    ["8px → var(--radius-md)", "radius"],
    ["#000 → var(--ink)", "color"],
    ["4px → var(--space-1)", "spacing"],
  ])("%s is %s", (annotation, kind) => {
    expect(vocabularyKindForAnnotation(drift, annotation)).toBe(kind);
  });

  it("falls back to the value itself for an unknown property", () => {
    expect(
      vocabularyKindForAnnotation(
        { type: "hardcoded-value", message: 'Component "X" has 1 hardcoded value', details: { values: [{ property: "mystery", value: "#abc", token: "t" }] } },
        "#abc → t",
      ),
    ).toBe("color");
  });
});

// CodeRabbit on #46, 2026-12-23.
describe("parseVocabularyAnnotation suffixes", () => {
  it.each([
    ["#ffffff → Blue (Primary)", "Blue (Primary)"],
    ["#3b82f6 → --color-primary (92% match)", "--color-primary"],
    // The Tailwind scanner adds this note (arbitrary-detector.ts).
    ["text-[16px] → text-base (same size; text-base also sets a line height)", "text-base"],
    ["#fff → var(--surface)", "var(--surface)"],
  ])("%s names %s", (annotation, token) => {
    expect(parseVocabularyAnnotation(annotation)?.token).toBe(token);
  });
});

describe("inferVocabularyKind for font sizes", () => {
  const kind = (message: string) => inferVocabularyKind({ type: "hardcoded-value", message });

  it("calls a font size a type size", () => {
    expect(kind("Hardcoded font size in a.css: 14px.")).toBe("type");
  });

  it("stays on spacing when the message names both, or only a size value", () => {
    expect(kind("Hardcoded spacing / font size in a.css: 16px, 14px.")).toBe("spacing");
    expect(kind('Component "Card" has 1 hardcoded size value: 17px')).toBe("spacing");
  });
});

describe("propertyVocabularyKind for lengths with a color word in the name", () => {
  it.each([
    ["strokeWidth", "border"],
    ["stroke-width", "border"],
    ["backgroundSize", "spacing"],
    ["background-position", "spacing"],
    ["outlineOffset", "spacing"],
    ["stroke", "color"],
    ["backgroundColor", "color"],
    ["background-color", "color"],
    ["background", "color"],
  ])("%s is %s", (property, kind) => {
    expect(propertyVocabularyKind(property)).toBe(kind);
  });
});
