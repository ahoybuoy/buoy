import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ScanOrchestrator } from "../orchestrator.js";
import { assessTokenReach, describeUnloadedTokenFile } from "../token-reach.js";
import { buildAutoConfig } from "../../config/auto-detect.js";
import { issuesFromSignals } from "../../mcp/file-check.js";
import { extractFileSignals } from "../../mcp/file-check.js";
import type { BuoyConfig } from "../../config/schema.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "buoy-reach-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

// Cut from Lambgoat (ASP.NET Core). design-tokens.css sits outside wwwroot:
// no <link>, no bundleconfig entry; only Buoy's config names it. tokens.css
// is bundled into site.min.css by bundleconfig.json. Both define --radius-sm,
// with different values; site.css uses var(--radius-sm) from tokens.css.
const LAMBGOAT = {
  "src/Lambgoat.Web/design-tokens.css": ":root {\n  /* Colors */\n  --color-neutral-50: #ffffff;\n  --color-neutral-200: #666666;\n  --font-size-sm: 24px;\n  --font-size-base: 32px;\n  --radius-none: 3px;\n  --radius-sm: 8px;\n}\n",
  "src/Lambgoat.Web/wwwroot/css/tokens.css": ":root {\n    --color-surface:     #ffffff;\n    --space-md: 16px;\n    --radius-sm: 4px;\n}\n\n.dark-mode {\n    --color-surface:    #1e1e1f;\n}\n",
  "src/Lambgoat.Web/wwwroot/css/site.css": ".card { border-radius: var(--radius-sm); padding: var(--space-md); }\n.badge-count { background-color: #fff; font-size: 24px; }\n",
  "src/Lambgoat.Web/bundleconfig.json": JSON.stringify([{ outputFileName: "wwwroot/css/site.min.css", inputFiles: ["wwwroot/css/site.css", "wwwroot/css/tokens.css", "wwwroot/css/games.css"] }], null, 2),
  "src/Lambgoat.Web/Views/Shared/_Layout.cshtml": "<link rel=\"stylesheet\" href=\"~/css/site.min.css\" asp-append-version=\"true\" />\n",
  "buoy.config.mjs": "export default { sources: { tokens: { enabled: true, files: ['src/Lambgoat.Web/design-tokens.css', 'src/Lambgoat.Web/wwwroot/css/site.css'] } } };\n",
};

const tokenPaths = (tokens: { source: unknown }[]) => [...new Set(tokens.map((t) => (t.source as { path: string }).path))];

describe("token files nothing loads", () => {
  it("finds a token file that is neither linked, imported, bundled nor used", async () => {
    const root = project(LAMBGOAT);
    // Judged on every token scanned. (The scan's own token list leaves out
    // design-tokens.css's --radius-sm, which tokens.css defines and loads.)
    const { unloadedTokenFiles } = await new ScanOrchestrator(configNaming(["src/Lambgoat.Web/design-tokens.css"]), root).scanTokens();
    expect(unloadedTokenFiles).toEqual([{ path: "src/Lambgoat.Web/design-tokens.css", tokens: 6, named: true }]);
    const { unloaded } = await assessTokenReach(root, [
      ...(await new ScanOrchestrator(configNaming(["src/Lambgoat.Web/design-tokens.css"]), root).scanTokens()).tokens,
    ]);
    expect(unloaded.map((f) => f.path)).toEqual(["src/Lambgoat.Web/design-tokens.css"]);
    expect(describeUnloadedTokenFile(unloadedTokenFiles![0]!)).toMatch(/^src\/Lambgoat\.Web\/design-tokens\.css: 6 tokens, none used anywhere/);
  });

  it("zero-config: never suggests or serves tokens from it, and says so", async () => {
    const root = project(LAMBGOAT);
    const { rm } = await import("node:fs/promises");
    await rm(join(root, "buoy.config.mjs"));
    const { config } = await buildAutoConfig(root);
    const result = await new ScanOrchestrator(config, root).scan({ sources: ["tokens"] });
    expect(tokenPaths(result.tokens)).toEqual(["src/Lambgoat.Web/wwwroot/css/tokens.css"]);
    expect(result.unloadedTokenFiles).toEqual([{ path: "src/Lambgoat.Web/design-tokens.css", tokens: 6, named: false }]);

    const css = LAMBGOAT["src/Lambgoat.Web/wwwroot/css/site.css"];
    const issues = issuesFromSignals(extractFileSignals(css, "src/Lambgoat.Web/wwwroot/css/site.css"), result.tokens);
    // Before: "#fff → var(--color-neutral-50)" and "24px → var(--font-size-sm)",
    // variables no page defines. --color-surface turns #1e1e1f in dark mode.
    expect(issues.find((i) => i.current === "#fff")?.suggested).toBeUndefined();
    expect(issues.find((i) => i.current === "24px")?.suggested).toBeUndefined();
  });

  it("configured: keeps a file the config names, warns, and ranks loaded tokens first", async () => {
    const root = project(LAMBGOAT);
    const result = await new ScanOrchestrator(configNaming(["src/Lambgoat.Web/design-tokens.css", "src/Lambgoat.Web/wwwroot/css/site.css"]), root).scan({ sources: ["tokens"] });
    expect(result.unloadedTokenFiles).toEqual([{ path: "src/Lambgoat.Web/design-tokens.css", tokens: 6, named: true }]);
    const names = result.tokens.map((t) => `${t.name} ${(t.source as { path: string }).path.split("/").pop()}`);
    expect(names.indexOf("--color-surface tokens.css")).toBeLessThan(names.indexOf("--color-neutral-50 design-tokens.css"));
    // This used to expect design-tokens.css's --radius-sm (8px) kept after
    // tokens.css's (4px). Kept at all, the two values made fixedValueTokens
    // treat --radius-sm as varying and drop both, so `border-radius: 4px` lost
    // its token. The loaded definition wins outright.
    expect(names).toContain("--radius-sm tokens.css");
    expect(names).not.toContain("--radius-sm design-tokens.css");
    const css = ".chip { border-radius: 4px; }\n";
    const issues = issuesFromSignals(extractFileSignals(css, "src/Lambgoat.Web/wwwroot/css/chip.css"), result.tokens);
    expect(issues.find((i) => i.current === "4px")?.suggested).toBe("var(--radius-sm)");
  });

  it("keeps a token a loaded file also defines, whichever file was scanned first", async () => {
    // design-tokens.css sorts before wwwroot/css/tokens.css, so the scanner
    // folds the loaded file's --space-md into the unloaded file's token.
    const root = project({
      "src/Web/design-tokens.css": ":root {\n  --space-md: 16px;\n  --font-size-sm: 24px;\n}\n",
      "src/Web/wwwroot/css/tokens.css": ":root {\n  --space-md: 16px;\n}\n",
      "src/Web/Views/Shared/_Layout.cshtml": "<link rel=\"stylesheet\" href=\"~/css/tokens.css\" />\n",
    });
    const config = configNaming(["src/Web/design-tokens.css", "src/Web/wwwroot/css/tokens.css"], { discovered: true });
    const result = await new ScanOrchestrator(config, root).scan({ sources: ["tokens"] });
    expect(result.unloadedTokenFiles).toEqual([{ path: "src/Web/design-tokens.css", tokens: 2, named: false }]);
    expect(result.tokens.map((t) => t.name)).toEqual(["--space-md"]);
  });

  it("counts a file loaded by import, @use or a name only it defines", async () => {
    const root = project({
      "src/styles/theme.css": ":root { --brand: #3b82f6; }",
      "src/main.ts": "import './styles/theme.css';",
      "app/_tokens.scss": "$gap: 8px;",
      "app/app.scss": "@use 'tokens';\n.a { margin: tokens.$gap; }",
      "assets/globbed.css": ":root { --only-here: 2px; }",
      "assets/page.css": ".b { margin: var(--only-here); }",
      "docs/unused.css": ":root { --never: 1px; }",
      "README.md": "See docs/unused.css",
    });
    const tokens = (await new ScanOrchestrator(configNaming(["src/styles/theme.css", "app/_tokens.scss", "assets/globbed.css", "docs/unused.css"]), root).scanTokens()).tokens;
    const { unloaded } = await assessTokenReach(root, tokens);
    expect(unloaded.map((f) => f.path)).toEqual(["docs/unused.css"]);
  });
});

function configNaming(files: string[], extra: { discovered?: boolean } = {}): BuoyConfig {
  return { project: { name: "t" }, sources: { tokens: { enabled: true, files, canonical: [], ...extra } }, drift: {}, system: {}, health: {}, claude: {}, output: {}, experimental: {} } as unknown as BuoyConfig;
}
