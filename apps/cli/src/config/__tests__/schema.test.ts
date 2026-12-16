import { describe, it, expect } from "vitest";
import { BuoyConfigSchema } from "../schema.js";

describe("experimental config", () => {
  it("should accept experimental.repeatedPatternDetection", () => {
    const config = {
      project: { name: "test" },
      experimental: {
        repeatedPatternDetection: true,
      },
    };
    const result = BuoyConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.experimental?.repeatedPatternDetection).toBe(true);
    }
  });

  it("should accept tokens.canonical glob patterns", () => {
    const config = {
      project: { name: "test" },
      sources: {
        tokens: {
          enabled: true,
          canonical: ["design-tokens/**/*.json", "tokens/variables.css"],
        },
      },
    };
    const result = BuoyConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.sources.tokens?.canonical).toEqual([
        "design-tokens/**/*.json",
        "tokens/variables.css",
      ]);
    }
  });

  it("should default canonical to empty array", () => {
    const config = {
      project: { name: "test" },
      sources: {
        tokens: { enabled: true },
      },
    };
    const result = BuoyConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.sources.tokens?.canonical).toEqual([]);
    }
  });

  it("keeps an optional decision date and still loads a rule without one", () => {
    const config = {
      project: { name: "test" },
      drift: {
        ignore: [{ value: "12.5px", reason: "caption", date: "2026-03-02" }, { file: "src/legacy/**" }],
        enforce: [{ type: "hardcoded-color", reason: "tokens", date: "2024-11-03" }],
      },
    };
    const result = BuoyConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.drift.ignore[0]).toMatchObject({ value: "12.5px", date: "2026-03-02" });
      expect(result.data.drift.ignore[1]).toEqual({ file: "src/legacy/**" });
      expect(result.data.drift.enforce[0]?.date).toBe("2024-11-03");
    }
  });

  it("should accept drift.types configuration", () => {
    const config = {
      project: { name: "test" },
      drift: {
        types: {
          "repeated-pattern": {
            enabled: true,
            severity: "warning",
            minOccurrences: 5,
            matching: "tight",
          },
          "hardcoded-value": {
            enabled: false,
          },
        },
      },
    };
    const result = BuoyConfigSchema.safeParse(config);
    expect(result.success).toBe(true);
  });
});
