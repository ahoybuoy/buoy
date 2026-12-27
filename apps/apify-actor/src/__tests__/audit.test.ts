import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auditProjectDirectory, auditSnippet } from "../audit.js";
import { listDriftRules } from "../rules.js";

function writeFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "buoy-actor-fixture-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture-ui",
      private: true,
      dependencies: { react: "18.3.1" },
    }),
  );
  writeFileSync(
    join(root, "src", "tokens.css"),
    ":root {\n  --color-primary: #1a73e8;\n  --color-white: #ffffff;\n  --space-2: 8px;\n}\n",
  );
  writeFileSync(
    join(root, "src", "Button.tsx"),
    `import "./tokens.css";\nexport function Button() {\n  return <button style={{ color: "#ff0000", padding: "13px", background: "#1a73e8" }}>Save</button>;\n}\n`,
  );
  return root;
}

describe("Buoy drift audit", () => {
  it("returns structured drift findings and fix suggestions for a fixture repo", async () => {
    const root = writeFixture();
    const result = await auditProjectDirectory(root, {
      repositoryUrl: "https://github.com/example/fixture",
      includeFixes: true,
      maxFiles: 100,
    });

    expect(result.kind).toBe("repo-audit");
    expect(result.summary.componentCount).toBeGreaterThan(0);
    expect(result.summary.tokenCount).toBeGreaterThan(0);
    expect(result.summary).toHaveProperty("health");
    expect(result.drifts.length + result.issues.length).toBeGreaterThan(0);
    const haystack = JSON.stringify(result);
    expect(haystack).toMatch(/#ff0000|#1a73e8|13px|hardcoded/i);
    expect(result.fixes.length).toBeGreaterThan(0);
    expect(
      result.fixes.some(
        (fix) =>
          /color-primary|1a73e8|token/i.test(fix.suggested) ||
          fix.suggested.length > 0,
      ),
    ).toBe(true);
  });

  it("audits a raw snippet against a token spec", async () => {
    const result = await auditSnippet({
      filename: "Button.tsx",
      code: `export function Button() { return <button style={{ color: "#1a73e8", padding: 8 }} />; }\n`,
      tokens: {
        color: { primary: { $value: "#1a73e8", $type: "color" } },
        spacing: { 2: { $value: "8px", $type: "dimension" } },
      },
    });
    expect(result.kind).toBe("snippet-audit");
    expect(result.summary.tokenCount).toBeGreaterThan(0);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(
      result.issues.some(
        (issue) => issue.suggested || issue.tokenSuggestions?.length,
      ),
    ).toBe(true);
  });

  it("does not leak values from a stylesheet symlink that escapes the project root", async () => {
    const outside = mkdtempSync(join(tmpdir(), "buoy-actor-out-"));
    writeFileSync(
      join(outside, "secret.css"),
      ":root { --leaked-secret: #c0ffee; }\n.leak { color: #c0ffee; }\n",
    );
    const root = writeFixture();
    symlinkSync(join(outside, "secret.css"), join(root, "src", "leak.css"));

    const result = await auditProjectDirectory(root, {
      repositoryUrl: "https://github.com/example/fixture",
      includeFixes: true,
      maxFiles: 100,
    });
    const haystack = JSON.stringify(result);
    expect(haystack).not.toMatch(/#c0ffee|leaked-secret/i);
    expect(result.summary.componentCount).toBeGreaterThan(0);
  });

  it("lists supported drift rules from Buoy core", () => {
    const rules = listDriftRules();
    expect(rules.some((rule) => rule.type === "hardcoded-value")).toBe(true);
    expect(rules.find((rule) => rule.type === "unused-token")?.optIn).toBe(
      true,
    );
  });
});
