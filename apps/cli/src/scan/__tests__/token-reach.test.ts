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

describe("token reach: what counts as loading a stylesheet (CodeRabbit on #51)", () => {
  async function unloadedIn(files: Record<string, string>, tokenFiles: string[]): Promise<string[]> {
    const root = project(files);
    // Judged on every token scanned, as the scan judges them.
    const { unloadedTokenFiles } = await new ScanOrchestrator(configNaming(tokenFiles), root).scanTokens();
    return (unloadedTokenFiles ?? []).map((f) => f.path);
  }

  it("reads an MDX page's imports, not its prose", async () => {
    expect(await unloadedIn({
      "src/styles/tokens.css": ":root { --brand-mdx: #123456; }",
      "src/pages/index.mdx": "import '../styles/tokens.css'\n\n# Home\n",
      "docs/notes.css": ":root { --notes-only: 3px; }",
      "docs/guide.mdx": "# Guide\n\nEdit notes.css to change the gap, e.g. `var(--notes-only)`.\n\n```css\n@import 'notes.css';\n```\n",
    }, ["src/styles/tokens.css", "docs/notes.css"])).toEqual(["docs/notes.css"]);
  });

  it("tells two stylesheets with the same file name apart", async () => {
    expect(await unloadedIn({
      "src/live/tokens.css": ":root { --radius-sm: 4px; }",
      "archive/tokens.css": ":root { --radius-sm: 8px; }",
      "index.html": "<link rel=\"stylesheet\" href=\"src/live/tokens.css\">",
    }, ["src/live/tokens.css", "archive/tokens.css"])).toEqual(["archive/tokens.css"]);
  });

  it("does not take a file too big to read as proof nothing loads a stylesheet", async () => {
    // An index.html past the 1 MB read limit linked tokens.css; the link was
    // skipped and tokens.css called unloaded.
    const big = `<link rel="stylesheet" href="tokens.css">\n${"<p>filler</p>\n".repeat(90_000)}`;
    expect(big.length).toBeGreaterThan(1_000_000);
    expect(await unloadedIn({ "tokens.css": ":root { --gap-big: 5px; }", "index.html": big }, ["tokens.css"])).toEqual([]);
  });

  it("follows an import.meta.glob of stylesheets", async () => {
    expect(await unloadedIn({
      "src/styles/tokens.css": ":root { --glob-brand: #abcdef; }",
      "src/other/stray.css": ":root { --stray: 1px; }",
      "src/main.ts": "const styles = import.meta.glob('./styles/*.css', { eager: true });\n",
    }, ["src/styles/tokens.css", "src/other/stray.css"])).toEqual(["src/other/stray.css"]);
  });

  // CodeRabbit on #52.
  it("reads a quoted path with spaces in it", async () => {
    expect(await unloadedIn({
      "src/styles/design system/tokens.css": ":root { --space-path: 6px; }",
      "archive/tokens.css": ":root { --space-path: 9px; }",
      "index.html": "<link rel=\"stylesheet\" href=\"src/styles/design system/tokens.css\">",
    }, ["src/styles/design system/tokens.css", "archive/tokens.css"])).toEqual(["archive/tokens.css"]);
  });

  it("reads a Windows path written with JSON-escaped backslashes", async () => {
    expect(await unloadedIn({
      "src/Web/wwwroot/css/tokens.css": ":root { --json-path: #0a0a0a; }",
      "archive/tokens.css": ":root { --json-path: #0b0b0b; }",
      "src/Web/bundleconfig.json": "[{ \"outputFileName\": \"wwwroot/css/site.min.css\", \"inputFiles\": [\"wwwroot\\\\css\\\\tokens.css\"] }]",
    }, ["src/Web/wwwroot/css/tokens.css", "archive/tokens.css"])).toEqual(["archive/tokens.css"]);
  });

  it("applies a glob's ! exclusions to the patterns they sit with", async () => {
    expect(await unloadedIn({
      "src/styles/tokens.css": ":root { --kept: 1px; }",
      "src/styles/archive.css": ":root { --archived: 2px; }",
      "src/main.ts": "import.meta.glob(['./styles/*.css', '!./styles/archive.css'], { eager: true });\n",
      "src/Web/wwwroot/css/site.css": ":root { --site: 3px; }",
      "src/Web/wwwroot/css/legacy.css": ":root { --legacy: 4px; }",
      "src/Web/bundleconfig.json": "[{ \"outputFileName\": \"wwwroot/css/site.min.css\", \"inputFiles\": [\"wwwroot/css/*.css\", \"!wwwroot/css/legacy.css\"] }]",
    }, ["src/styles/tokens.css", "src/styles/archive.css", "src/Web/wwwroot/css/site.css", "src/Web/wwwroot/css/legacy.css"]))
      .toEqual(["src/styles/archive.css", "src/Web/wwwroot/css/legacy.css"]);
  });

  it("counts a stylesheet imported ?inline or ?url as loaded", async () => {
    // Not a CodeRabbit fix: ?inline CSS goes into a shadow root
    // (adoptedStyleSheets, Lit's unsafeCSS) and ?url into a <link>, so the
    // tokens it defines apply there. A plain import of './x.css?inline'
    // already counts; a glob is the same.
    expect(await unloadedIn({
      "src/styles/tokens.css": ":root { --inline-brand: #abcdef; }",
      "src/main.ts": "const sheets = import.meta.glob('./styles/*.css', { query: '?inline', import: 'default' });\n",
    }, ["src/styles/tokens.css"])).toEqual([]);
  });

  it("skips MDX code fences that are indented or longer than three marks", async () => {
    expect(await unloadedIn({
      "notes.css": ":root { --notes-fence: 3px; }",
      "sample.css": ":root { --sample-fence: 4px; }",
      "docs/guide.mdx": "# Guide\n\n1. Import the notes:\n\n   ```js\n   import '../notes.css'\n   ```\n\n````mdx\nimport '../sample.css'\n````\n",
    }, ["notes.css", "sample.css"])).toEqual(["notes.css", "sample.css"]);
  });

  // CodeRabbit on #52's fixes (33eaf98).
  it("ends inline code at a blank line written with CRLF", async () => {
    expect(await unloadedIn({
      "gap.css": ":root { --gap-crlf: 3px; }",
      "docs/guide.mdx": "# Guide\r\n\r\nA stray ` here.\r\n\r\nSet the gap with var(--gap-crlf).\r\n\r\nAnother stray ` there.\r\n",
    }, ["gap.css"])).toEqual([]);
  });

  it("keeps MDX ESM and JSX expressions, template literals included", async () => {
    expect(await unloadedIn({
      "gap.css": ":root { --gap-esm: 3px; }",
      "pad.css": ":root { --pad-jsx: 4px; }",
      "docs/card.mdx": "export const css = `\n.card { padding: var(--gap-esm); }\n`;\n\n<style>{css}</style>\n\n<div style={{ padding: `var(--pad-jsx)` }} />\n",
    }, ["gap.css", "pad.css"])).toEqual([]);
  });

  it("reads a link to a file whose name starts with !", async () => {
    expect(await unloadedIn({
      "styles/!tokens.css": ":root { --bang-name: 5px; }",
      "styles/index.html": "<link rel=\"stylesheet\" href=\"!tokens.css\">",
    }, ["styles/!tokens.css"])).toEqual([]);
  });

  it("skips MDX inline code written with double backticks", async () => {
    expect(await unloadedIn({
      "notes.css": ":root { --notes-tick: 3px; }",
      "docs/guide.mdx": "# Guide\n\nSet the gap with ``var(--notes-tick)`` or ``a `quoted` var(--notes-tick)``.\n",
    }, ["notes.css"])).toEqual(["notes.css"]);
  });
});

describe("a loaded token never takes on an unloaded file's theme (CodeRabbit on #51)", () => {
  it("keeps the loaded file's fixed value as the fix, whichever file was scanned first", async () => {
    // design-tokens.css sorts first and gives --surface a dark-mode value. The
    // scanner folded tokens.css's plain white into that record, so the loaded
    // token looked like it varied and `background: #fff` lost its token.
    const root = project({
      "src/Web/design-tokens.css": ":root { --surface: #fff; }\n.dark-mode { --surface: #1e1e1f; }\n",
      "src/Web/wwwroot/css/tokens.css": ":root { --surface: #fff; }\n",
      "src/Web/Views/Shared/_Layout.cshtml": "<link rel=\"stylesheet\" href=\"~/css/tokens.css\" />\n",
    });
    const config = configNaming(["src/Web/design-tokens.css", "src/Web/wwwroot/css/tokens.css"]);
    const { tokens, unloadedTokenFiles } = await new ScanOrchestrator(config, root).scanTokens();
    expect(unloadedTokenFiles?.map((f) => f.path)).toEqual(["src/Web/design-tokens.css"]);
    const issues = issuesFromSignals(extractFileSignals(".card { background: #fff; }\n", "src/Web/wwwroot/css/card.css"), tokens);
    expect(issues.find((i) => i.current === "#fff")?.suggested).toBe("var(--surface)");
  });
});
