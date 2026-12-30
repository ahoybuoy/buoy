/**
 * Regression tests for the independent review of PR #57.
 */
import { describe, expect, it } from "vitest";
import type { DesignToken } from "@buoy-design/core";
import { extractFileSignals, issuesFromSignals, lineEdit } from "../file-check.js";
import { findTokenFiles } from "../../config/auto-detect.js";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function token(name: string, value: DesignToken["value"], category: DesignToken["category"]): DesignToken {
  return {
    id: name,
    name,
    category,
    value,
    source: { type: "json", path: "tokens.json" },
    aliases: [],
    usedBy: [],
    metadata: {},
    scannedAt: new Date(),
  };
}

describe("H2: MCP font-size edits keep the length hint", () => {
  it("rewrites text-[17px] to text-[length:var(--font-size-body)]", () => {
    const src = `export const A = () => <span className="text-[17px]" />;`;
    const issues = issuesFromSignals(
      extractFileSignals(src, "src/A.tsx"),
      [token("--font-size-body", { type: "raw", value: "17px" }, "typography")],
    );
    const edit = lineEdit(issues[0]!, src);
    expect(edit?.after).toContain("text-[length:var(--font-size-body)]");
    expect(edit?.after).not.toContain("text-[var(--font-size-body)]");
  });
});

describe("spread navigation props are not colours", () => {
  it("does not rewrite href in a spread props object", () => {
    const src = `const props = { href: "#2563eb" };\nexport const A = () => <a {...props}>x</a>;\n`;
    const issues = issuesFromSignals(
      extractFileSignals(src, "src/A.tsx"),
      [token("--brand", { type: "color", hex: "#2563eb" }, "color")],
    );
    expect(issues).toEqual([]);
  });
});

describe("M7: zero-config discovery skips manifests", () => {
  it("does not return package.json or tsconfig.json from a tokens folder", async () => {
    const root = mkdtempSync(join(tmpdir(), "buoy-m7-"));
    const files = {
      "packages/tokens/package.json": JSON.stringify({ name: "@acme/tokens" }),
      "packages/tokens/tsconfig.json": '{\n  // jsonc\n  "compilerOptions": { "strict": true }\n}\n',
      "packages/tokens/src/primitives.json": JSON.stringify({ color: { green: { $value: "#16a34a", $type: "color" } } }),
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    expect(await findTokenFiles(root)).toEqual(["packages/tokens/src/primitives.json"]);
  });
});
