import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Component, DesignToken } from "@buoy-design/core";
import { buildFileContext, categoriesIn, tokenNeedles } from "../file-context.js";
import { createBuoyMcpServer } from "../server.js";
import { ScanOrchestrator } from "../../scan/orchestrator.js";

const color = (name: string, hex: string, deprecated = false) =>
  ({ name, category: "color", value: { type: "color", hex }, source: { type: "css", path: "src/tokens.css" }, metadata: deprecated ? { deprecated: true } : {} }) as unknown as DesignToken;
const space = (name: string, value: number) =>
  ({ name, category: "spacing", value: { type: "spacing", value, unit: "px" }, source: { type: "css", path: "src/tokens.css" } }) as unknown as DesignToken;
const component = (name: string, path: string, deprecated = false) =>
  ({ id: `react:${path}:${name}`, name, source: { type: "react", path, exportName: name }, metadata: deprecated ? { deprecated: true } : {} }) as unknown as Component;

describe("tokenNeedles", () => {
  const count = (name: string, text: string) => tokenNeedles(name).reduce((n, re) => n + (text.match(re)?.length ?? 0), 0);

  it("finds CSS variables, Tailwind v4 utilities and Sass variables", () => {
    expect(count("--color-buoy", "color: var(--color-buoy);")).toBe(1);
    expect(count("--color-buoy", 'className="bg-buoy text-buoy hover:bg-buoy-light"')).toBe(2);
    expect(count("$space-2", "padding: $space-2;")).toBe(1);
  });

  it("does not count a longer token that shares the name", () => {
    expect(count("--color-navy", 'className="bg-navy-dark"')).toBe(0);
  });

  it("only counts utilities from the token's own namespace", () => {
    expect(count("--text-sm", 'className="text-sm rounded-sm shadow-sm"')).toBe(1);
    expect(count("--radius-sm", 'className="text-sm rounded-sm rounded-tl-sm"')).toBe(2);
    expect(count("--spacing-4", 'className="p-4 mt-4 gap-x-4 text-4"')).toBe(3);
  });

  it("matches dotted tokens only in their own utility namespace", () => {
    expect(count("color.small", 'className="bg-small text-small"')).toBe(2);
    expect(count("color.small", 'className="p-small"')).toBe(0);
    expect(count("color.small", "const x = color.small;")).toBe(1);
  });
});

describe("categoriesIn", () => {
  it("reads the kinds of values a file deals in", () => {
    expect([...categoriesIn('<p className="text-sm p-4 rounded-lg bg-gray-100">')].sort())
      .toEqual(["border", "color", "spacing", "typography"]);
    expect([...categoriesIn("export const x = 1;")]).toEqual([]);
  });
});

describe("buildFileContext", () => {
  const tokens = [
    color("--color-brand", "#1a73e8"), color("--color-muted", "#6b7280"), color("--color-danger", "#dc2626"),
    space("--space-4", 16), space("--space-1", 4), space("--space-2", 8),
  ];
  const components = [
    component("Button", "src/components/Button.tsx"),
    component("Badge", "src/components/Badge.tsx"),
    component("Modal", "src/overlays/Modal.tsx"),
    component("Card", "src/components/Card.tsx"),
  ];

  it("returns what the file needs, not the whole system", () => {
    const ctx = buildFileContext({
      file: { path: "src/components/Card.tsx", content: 'import { Modal } from "../overlays/Modal";\n<div className="bg-brand p-[12px]">' },
      neighbors: [{ path: "src/components/Button.tsx", content: 'className="text-muted"' }],
      tokens, components,
      issues: [{ file: "src/components/Card.tsx", line: 2, type: "hardcoded-spacing", severity: "warning", message: "", current: "12px", suggested: "--space-3" }],
    });
    expect(ctx.usedHere).toEqual(["--color-brand #1a73e8 ×1"]);
    expect(ctx.usedNearby).toEqual(["--color-muted #6b7280 ×1"]);
    // Only ordered scales the file deals in (spacing here; colours come from the used lists).
    expect(Object.keys(ctx.scales)).toEqual(["spacing"]);
    expect(ctx.scales.spacing).toEqual(["--space-1 4px", "--space-2 8px", "--space-4 16px"]);
    // Imported first, then the same folder; not the file's own component.
    expect(ctx.components).toEqual([
      "Modal src/overlays/Modal.tsx (imported)",
      "Badge src/components/Badge.tsx",
      "Button src/components/Button.tsx",
    ]);
    expect(ctx.existingIssues).toEqual({ total: 1, top: ["line 2: 12px -> --space-3"] });
    expect(ctx.avoid).toBeUndefined();
  });

  it("handles a file that does not exist yet", () => {
    const ctx = buildFileContext({ file: { path: "src/components/New.tsx", content: "" }, neighbors: [], tokens, components, issues: [] });
    expect(ctx.usedHere).toEqual([]);
    expect(ctx.scales).toEqual({});
    expect(ctx.components.map((c) => c.split(" ")[0])).toEqual(["Badge", "Button", "Card"]);
    expect(ctx.avoid).toBeUndefined();
  });

  it("never recommends deprecated components and lists referenced deprecated patterns in avoid", () => {
    const ctx = buildFileContext({
      file: {
        path: "src/components/Card.tsx",
        content: 'import { OldButton } from "./OldButton";\n<div className="bg-legacy" />',
      },
      neighbors: [{ path: "src/components/Button.tsx", content: 'className="text-muted"\n<OldBadge />' }],
      tokens: [...tokens, color("--color-legacy", "#111111", true)],
      components: [
        ...components,
        component("OldButton", "src/components/OldButton.tsx", true),
        component("OldBadge", "src/components/OldBadge.tsx", true),
      ],
      issues: [],
    });
    expect(ctx.components.some((c) => c.startsWith("OldButton") || c.startsWith("OldBadge"))).toBe(false);
    expect(ctx.usedHere.some((t) => t.startsWith("--color-legacy"))).toBe(false);
    expect(ctx.avoid).toEqual([
      "--color-legacy (deprecated token)",
      "OldBadge src/components/OldBadge.tsx (deprecated component)",
      "OldButton src/components/OldButton.tsx (deprecated component)",
    ]);
    expect(ctx.note).toMatch(/avoid/);
    expect(ctx.note).toMatch(/neighboring files/);
  });

  it("does not warn about a deprecated component when only a live namesake is imported", () => {
    const ctx = buildFileContext({
      file: { path: "src/ui/Card.tsx", content: 'import { Button } from "./Button";\n<Button />' },
      neighbors: [],
      tokens,
      components: [
        component("Button", "src/ui/Button.tsx"),
        component("Button", "src/legacy/Button.tsx", true),
      ],
      issues: [],
    });
    expect(ctx.avoid).toBeUndefined();
  });

  it("does not treat a spacing utility as a use of a deprecated colour token", () => {
    const ctx = buildFileContext({
      file: { path: "src/components/Card.tsx", content: 'className="p-small"' },
      neighbors: [],
      tokens: [...tokens, color("color.small", "#111111", true)],
      components,
      issues: [],
    });
    expect(ctx.avoid).toBeUndefined();
  });
});

describe("MCP server: slim tokens and context_for_file", () => {
  async function connect(dir: string) {
    const server = createBuoyMcpServer({ cwd: dir, version: "test" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      return JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
    };
    return call;
  }

  function repo() {
    const dir = mkdtempSync(join(tmpdir(), "buoy-ctx-"));
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "src", "components"), { recursive: true });
    const vars = Array.from({ length: 20 }, (_, i) => `  --color-shade-${i}: #${(100000 + i * 1111).toString().slice(0, 6)};`).join("\n");
    writeFileSync(join(dir, "src", "tokens.css"), `:root {\n  --color-brand: #1a73e8;\n${vars}\n  --space-2: 8px;\n  --space-4: 16px;\n}\n`);
    writeFileSync(join(dir, "src", "components", "Card.tsx"), 'export function Card() {\n  return <div style={{ color: "var(--color-brand)", padding: "16px" }}>hi</div>;\n}\n');
    return dir;
  }

  function semanticRepo() {
    const dir = mkdtempSync(join(tmpdir(), "buoy-role-"));
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "src", "components"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "role", dependencies: { react: "18" } }));
    writeFileSync(join(dir, "src", "tokens.css"), ":root {\n  --color-bg: #ffffff;\n  --color-text: #ffffff;\n  --color-border: #ffffff;\n  --color-white: #ffffff;\n}\n");
    writeFileSync(join(dir, "src", "main.tsx"), 'import "./tokens.css";\n');
    writeFileSync(join(dir, "src", "components", "Card.tsx"), 'export function Card() {\n  return <div style={{ backgroundColor: "#ffffff" }}>hi</div>;\n}\n');
    writeFileSync(
      join(dir, "src", "tokens.json"),
      JSON.stringify({
        color: {
          legacy: { $value: "#111111", $type: "color", $deprecated: true },
        },
      }),
    );
    writeFileSync(join(dir, "src", "components", "Legacy.tsx"), '/** @deprecated Use Card instead */\nexport function Legacy() {\n  return <div style={{ color: "var(--color-legacy)" }} />;\n}\n');
    writeFileSync(join(dir, "src", "components", "UsesLegacy.tsx"), 'import { Legacy } from "./Legacy";\nexport function UsesLegacy() {\n  return <Legacy />;\n}\nexport const legacy = "color.legacy";\n');
    return dir;
  }

  it("lists a summary without arguments and the full list with a category", async () => {
    const call = await connect(repo());
    const slim = await call("list_design_tokens");
    expect(slim.tokens).toBeUndefined();
    expect(slim.sample.color.length).toBeLessThanOrEqual(6);
    expect(slim.byCategory.color).toBeGreaterThan(6);
    const full = await call("list_design_tokens", { category: "color" });
    expect(full.tokens.length).toBe(full.byCategory.color);
  }, 60_000);

  it("returns the context for one file", async () => {
    const dir = repo();
    const call = await connect(dir);
    const ctx = await call("context_for_file", { file: "src/components/Card.tsx" });
    expect(ctx.file).toBe("src/components/Card.tsx");
    expect(ctx.usedHere.some((t: string) => t.startsWith("--color-brand "))).toBe(true);
    expect(ctx.scales.spacing).toEqual(["--space-2 8px", "--space-4 16px"]);
    expect(ctx.teamDecisions.sources[0]).toBe(".buoy.yaml");
    expect(ctx.avoid).toBeUndefined();
    const outside = await call("context_for_file", { file: "../elsewhere.tsx" });
    expect(outside.error).toMatch(/outside the repository/);
  }, 60_000);

  it("ranks find_token_for_value by property role and warns when several tokens share a value", async () => {
    const call = await connect(semanticRepo());
    const ambiguous = await call("find_token_for_value", { value: "#ffffff" });
    expect(ambiguous.matches.length).toBeGreaterThan(1);
    expect(ambiguous.suggestion).toMatch(/Multiple semantic tokens share that value/);
    const surface = await call("find_token_for_value", { value: "#ffffff", property: "background-color" });
    expect(surface.matches[0].name).toBe("--color-bg");
    const text = await call("find_token_for_value", { value: "#ffffff", property: "color" });
    expect(text.matches[0].name).toBe("--color-text");
    const border = await call("find_token_for_value", { value: "#ffffff", property: "border-color" });
    expect(border.matches[0].name).toBe("--color-border");
    const unknown = await call("find_token_for_value", { value: "#ffffff", property: "--panel-color" });
    expect(unknown.suggestion).toMatch(/Multiple semantic tokens share that value/);
  }, 60_000);

  it("keeps deprecated components and tokens out of context_for_file reuse lists", async () => {
    const call = await connect(semanticRepo());
    const ctx = await call("context_for_file", { file: "src/components/UsesLegacy.tsx" });
    expect(ctx.components.some((c: string) => c.startsWith("Legacy "))).toBe(false);
    expect(ctx.avoid).toEqual(expect.arrayContaining([
      "color.legacy (deprecated token)",
      "Legacy src/components/Legacy.tsx (deprecated component)",
    ]));
    expect(ctx.note).toMatch(/avoid/);
  }, 60_000);

  it("answers from one scan, even when the scan cache expires mid-answer", async () => {
    // CodeRabbit on #51: context_for_file took tokens from one getScan() and
    // the unloaded-file warning from a second, which could be a newer scan.
    const dir = repo();
    const call = await connect(dir);
    const scans = vi.spyOn(ScanOrchestrator.prototype, "scan");
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 31_000));
    try {
      await call("context_for_file", { file: "src/components/Card.tsx" });
      expect(scans).toHaveBeenCalledTimes(1);
      await call("list_design_tokens");
      expect(scans).toHaveBeenCalledTimes(2);
      await call("list_design_tokens", { category: "color" });
      expect(scans).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
      scans.mockRestore();
    }
  }, 60_000);
});
