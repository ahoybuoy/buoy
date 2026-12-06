/**
 * Which stylesheet token files the project actually loads.
 *
 * A CSS custom property only exists on a page whose stylesheet defines it.
 * Lambgoat kept a design-tokens.css (an early token export) outside wwwroot:
 * no <link>, no bundleconfig entry, no var() of any name only it defines.
 * Buoy still suggested `#fff → var(--color-neutral-50)` from it and served
 * agents its 24px "--font-size-sm", fixes that leave undefined variables.
 *
 * A token file counts as loaded when another project file names it (a link,
 * an @import/@use, a JS import, a bundler or build config) or uses a name
 * only it defines. Buoy's own config and docs do not count: naming a file to
 * Buoy does not put it on a page.
 */
import { readFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { glob } from "glob";
import type { DesignToken } from "@buoy-design/core";

/** Token sources whose names only resolve when their stylesheet is loaded. */
const STYLESHEET_SOURCES = new Set(["css", "scss"]);
/** DESIGN.md and theme files also yield "css" tokens; only stylesheets are linked from pages. */
const STYLESHEET_FILE = /\.(css|scss|sass|less)$/i;

const SEARCHED = "**/*.{css,scss,sass,less,html,htm,cshtml,razor,vbhtml,aspx,master,js,jsx,mjs,cjs,ts,tsx,vue,svelte,astro,json,erb,php,twig,liquid,hbs,njk,ejs,pug,jinja,jinja2,j2,xml,config,csproj,styl}";
const IGNORED = [
  "**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/.next/**", "**/out/**", "**/coverage/**",
  "**/.buoy/**", "**/bin/**", "**/obj/**",
  // Buoy's own config names token files without loading them.
  "**/buoy.config.*", "**/.buoy.yaml", "**/.buoy.yml", "**/.buoy.json",
  "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock",
];
const MAX_FILE_BYTES = 1_000_000;
const MAX_FILES = 25_000;

export interface UnloadedTokenFile {
  /** Project-relative path of the token file. */
  path: string;
  /** Tokens it defines. */
  tokens: number;
  /** The Buoy config names this file; its tokens are kept but ranked last. */
  named: boolean;
}

export interface TokenReach {
  /** Token files no page loads and whose own names nothing uses. */
  unloaded: UnloadedTokenFile[];
}

export function tokenSourcePath(token: DesignToken): string | undefined {
  const source = token.source as { path?: unknown } | undefined;
  return typeof source?.path === "string" ? source.path.replace(/\\/g, "/") : undefined;
}

/**
 * Every file that defines this token with this value: its source and the
 * stylesheets the scanner folded into it (alsoDefinedIn).
 */
export function tokenPaths(token: DesignToken): string[] {
  const path = tokenSourcePath(token);
  if (!path) return [];
  return [...new Set([path, ...(token.metadata?.alsoDefinedIn ?? []).map((p) => p.replace(/\\/g, "/"))])];
}

/** Markup and layouts link stylesheets, so they are read first; scripts last. */
function readOrder(file: string): number {
  const ext = extname(file).toLowerCase();
  if (/^\.(html?|cshtml|razor|vbhtml|aspx|master|erb|php|twig|liquid|hbs|njk|ejs|pug|jinja2?|j2|astro|vue|svelte)$/.test(ext)) return 0;
  if (/^\.(css|scss|sass|less|styl)$/.test(ext)) return 1;
  if (/^\.(json|xml|config|csproj)$/.test(ext)) return 2;
  return 3;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** How other files refer to a stylesheet: its file name, or an import of its stem (`@use 'tokens'`). */
function referencePattern(path: string): RegExp {
  const file = basename(path);
  const stem = basename(path, extname(path)).replace(/^_/, "");
  return new RegExp(`(^|[^\\w.-])${escape(file)}(?![\\w-])|['"\`(/]_?${escape(stem)}(\\.\\w+)?['"\`)]`);
}

/**
 * Find stylesheet token files nothing loads. Only CSS and Sass token files
 * are judged; JSON, TypeScript, Tailwind and DESIGN.md tokens are compiled or
 * read by tools, not linked from a page.
 */
export async function assessTokenReach(projectRoot: string, tokens: DesignToken[]): Promise<TokenReach> {
  const byFile = new Map<string, DesignToken[]>();
  for (const token of tokens) {
    if (!STYLESHEET_SOURCES.has(token.source?.type)) continue;
    // A token two stylesheets define is counted in both.
    for (const path of tokenPaths(token)) {
      if (STYLESHEET_FILE.test(path)) byFile.set(path, [...(byFile.get(path) ?? []), token]);
    }
  }
  if (byFile.size === 0) return { unloaded: [] };

  // Names defined by more than one token file resolve from whichever is
  // loaded; only a name a file alone defines says that file is in use.
  const definers = new Map<string, Set<string>>();
  for (const token of tokens) {
    for (const p of tokenPaths(token)) {
      definers.set(token.name, (definers.get(token.name) ?? new Set()).add(p));
    }
  }

  // Too many files to read them all: judge nothing rather than call a file
  // unloaded because its <link> was past the cut.
  const files = (await glob(SEARCHED, { cwd: projectRoot, ignore: IGNORED, nodir: true, dot: false }))
    .sort((a, b) => readOrder(a) - readOrder(b) || a.localeCompare(b));
  if (files.length > MAX_FILES) return { unloaded: [] };
  const referenced = new Set<string>();
  const patterns = [...byFile.keys()].map((path) => ({ path, re: referencePattern(path) }));
  const usedNames = new Map<string, Set<string>>(); // name -> files using it (two are enough)

  for (const rel of files) {
    const file = rel.replace(/\\/g, "/");
    let content: string;
    try {
      content = await readFile(join(projectRoot, rel), "utf-8");
    } catch {
      continue;
    }
    if (content.length > MAX_FILE_BYTES) continue;
    for (const { path, re } of patterns) {
      if (path !== file && !referenced.has(path) && re.test(content)) referenced.add(path);
    }
    // Every token file is linked or imported somewhere: nothing left to judge.
    if (referenced.size === patterns.length) return { unloaded: [] };
    for (const m of content.matchAll(/var\(\s*(--[\w-]+)|(\$[\w-]+)(?![\w-]|\s*:)/g)) {
      const name = m[1] ?? m[2]!;
      const users = usedNames.get(name) ?? new Set<string>();
      if (users.size < 2) usedNames.set(name, users.add(file));
    }
  }

  const unloaded: UnloadedTokenFile[] = [];
  for (const [path, defined] of byFile) {
    if (referenced.has(path)) continue;
    const ownNameUsed = defined.some((token) => {
      if ((definers.get(token.name)?.size ?? 0) > 1) return false;
      return [...(usedNames.get(token.name) ?? [])].some((user) => user !== path);
    });
    if (ownNameUsed) continue;
    unloaded.push({ path, tokens: defined.length, named: false });
  }
  return { unloaded: unloaded.sort((a, b) => a.path.localeCompare(b.path)) };
}

/** "design-tokens.css: 46 tokens, none used anywhere" */
export function describeUnloadedTokenFile(file: UnloadedTokenFile): string {
  return `${file.path}: ${file.tokens} token${file.tokens === 1 ? "" : "s"}, none used anywhere (no page loads this file and no code uses a name only it defines)`;
}
