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
import { stat } from "node:fs/promises";
import { readContainedFile } from "./containment.js";
import { basename, extname, join, posix } from "node:path";
import { glob } from "glob";
import { minimatch } from "minimatch";
import type { DesignToken } from "@buoy-design/core";

/** Token sources whose names only resolve when their stylesheet is loaded. */
const STYLESHEET_SOURCES = new Set(["css", "scss"]);
/** DESIGN.md and theme files also yield "css" tokens; only stylesheets are linked from pages. */
const STYLESHEET_FILE = /\.(css|scss|sass|less)$/i;

const SEARCHED = "**/*.{css,scss,sass,less,html,htm,cshtml,razor,vbhtml,aspx,master,js,jsx,mjs,cjs,ts,tsx,vue,svelte,astro,mdx,json,erb,php,twig,liquid,hbs,njk,ejs,pug,jinja,jinja2,j2,xml,config,csproj,styl}";
const IGNORED = [
  "**/node_modules/**", "**/.git/**", "**/dist/**", "**/build/**", "**/.next/**", "**/out/**", "**/coverage/**",
  "**/.buoy/**", "**/bin/**", "**/obj/**",
  // Buoy's own config names token files without loading them.
  "**/buoy.config.*", "**/.buoy.yaml", "**/.buoy.yml", "**/.buoy.json",
  "**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock",
];
// A file this big is not read; it could link anything, so nothing is judged.
const MAX_FILE_BYTES = 20_000_000;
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
  return new RegExp(`(^|[^\\w.-])${escape(file)}(?![\\w-])|['"\`(/]_?${escape(stem)}(\\.\\w+)?['"\`)]`, "g");
}

const PATH_CHAR = /[\w@~.\/\\-]/;
const QUOTED_CHAR = /[^'"`\n<>(){};,]/;

/**
 * Forward slashes, one between folders: `wwwroot\css` (Windows) and
 * `wwwroot\\css\\tokens.css` (the same path, JSON-escaped) are `wwwroot/css`.
 */
function slashes(path: string): string {
  return path.replace(/[\\/]+/g, "/");
}

/**
 * The paths written around a match: the run of path characters
 * (`~/css/tokens.css`, `../styles/tokens`), and when the match sits in a
 * quoted string, the whole string, which may hold spaces
 * (`"styles/design system/tokens.css"`).
 */
function pathsAround(content: string, at: number): string[] {
  let start = at;
  let end = at;
  while (start > 0 && PATH_CHAR.test(content[start - 1]!)) start--;
  while (end < content.length && PATH_CHAR.test(content[end]!)) end++;
  const paths = [content.slice(start, end)];
  let qs = start;
  let qe = end;
  while (qs > 0 && QUOTED_CHAR.test(content[qs - 1]!)) qs--;
  while (qe < content.length && QUOTED_CHAR.test(content[qe]!)) qe++;
  const quote = content[qs - 1];
  if ((qs < start || qe > end) && quote && /['"`]/.test(quote) && content[qe] === quote) paths.push(content.slice(qs, qe));
  return paths.map(slashes);
}

/** The ways a reference can spell this stylesheet's path: with or without extension and Sass underscore. */
function pathForms(path: string): string[] {
  const dir = posix.dirname(path);
  const file = basename(path);
  const names = [file, file.replace(/^_/, "")];
  const forms = new Set<string>();
  for (const name of names) {
    for (const n of [name, name.slice(0, name.length - extname(name).length)]) forms.add(dir === "." ? n : `${dir}/${n}`);
  }
  return [...forms];
}

/**
 * Does a path written in `from` name this stylesheet? A bare name
 * (`tokens.css`, `@use 'tokens'`) may be any file of that name. A path with
 * folders has to be this file's: resolved from the file that wrote it, or
 * the end of this file's path (`~/css/tokens.css`, `wwwroot/css/tokens.css`,
 * `/css/tokens.css` from a web root). `archive/tokens.css` is not
 * `src/live/tokens.css`.
 */
function namesStylesheet(written: string, from: string, path: string): boolean {
  const ref = written.replace(/[?#].*$/, "");
  if (!ref.includes("/")) return true;
  const forms = pathForms(path);
  if (/^\.\.?\//.test(ref) && forms.includes(posix.normalize(posix.join(posix.dirname(from), ref)))) return true;
  // Server templates resolve relative URLs from the page, not the file: compare the rest.
  const tail = ref.replace(/^(?:\.\.?\/)+/, "").replace(/^~?\/+/, "").replace(/^@\//, "");
  return tail !== "" && forms.some((f) => f === tail || f.endsWith(`/${tail}`));
}

function references(content: string, from: string, path: string, re: RegExp): boolean {
  for (const m of content.matchAll(re)) {
    const at = m.index! + Math.max(0, m[0].search(/\w/));
    if (pathsAround(content, at).some((written) => namesStylesheet(written, from, path))) return true;
  }
  return false;
}

/** A quoted `!path`: a glob's exclusion (`'!./styles/archive.css'`), which names a file to leave out. */
const EXCLUSION = /(['"`])!(?=[\w.\/\\~@*{])(?:(?!\1)[^\n])*\1/g;

/** Files a glob group loads: one of its patterns matches and none of its `!` exclusions. */
interface LoadingGlob {
  include: string[];
  exclude: string[];
}

/**
 * Globs that load stylesheets: Vite's `import.meta.glob('./styles/*.css')`
 * (from the importing file, or the root for `/src/...`) and BundlerMinifier
 * `inputFiles` globs (from bundleconfig.json's folder). A `!` pattern
 * excludes from the call or list it is written in. `named` is the content
 * with those exclusions blanked: they name a file only to leave it out. A
 * `!` anywhere else (`href="!tokens.css"`) is part of a file name.
 */
function loadingGlobs(content: string, from: string): { globs: LoadingGlob[]; named: string } {
  const groups: string[][] = [];
  let named = content;
  // Blank the exclusions in a group written at `start`, keeping every offset.
  const blankExclusions = (group: string, start: number) => {
    for (const q of group.matchAll(EXCLUSION)) {
      const at = start + q.index! + 1;
      named = named.slice(0, at) + " ".repeat(q[0].length - 2) + named.slice(at + q[0].length - 2);
    }
  };
  for (const call of content.matchAll(/import\.meta\.glob(?:Eager)?\s*(?:<[^>]*>)?\(\s*(\[[^\]]*\]|['"`][^'"`]+['"`])/g)) {
    groups.push([...call[1]!.matchAll(/['"`]([^'"`]+)['"`]/g)].map((q) => q[1]!));
    blankExclusions(call[1]!, call.index! + call[0].length - call[1]!.length);
  }
  if (basename(from).toLowerCase() === "bundleconfig.json") {
    for (const list of content.matchAll(/"inputFiles"\s*:\s*\[([^\]]*)\]/g)) {
      // Literal entries are found as references; only globs need matching.
      const entries = [...list[1]!.matchAll(/"([^"]*)"/g)].map((q) => q[1]!);
      if (entries.some((e) => !e.startsWith("!") && /[*?{]/.test(e))) groups.push(entries);
      blankExclusions(list[1]!, list.index! + list[0].indexOf("[") + 1);
    }
  }
  const dir = posix.dirname(from);
  const resolveGlob = (g: string) => {
    const p = slashes(g);
    return p.startsWith("/") ? p.slice(1) : posix.normalize(posix.join(dir, p));
  };
  const globs = groups.map((patterns) => ({
    include: patterns.filter((g) => !g.startsWith("!")).map(resolveGlob),
    exclude: patterns.filter((g) => g.startsWith("!")).map((g) => resolveGlob(g.slice(1))),
  }));
  return { globs, named };
}

function globLoads(globs: LoadingGlob[], path: string): boolean {
  const match = (g: string) => minimatch(path, g, { dot: true });
  return globs.some((group) => group.include.some(match) && !group.exclude.some(match));
}

/** Fenced code: up to three spaces in, three or more ``` or ~~~, closed by a fence as long, or the end. */
const FENCE = /^ {0,3}((`|~)\2{2,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1\2*[ \t]*$|(?![\s\S]))/gm;
/** A blank line, LF or CRLF: where a paragraph ends. */
const PARAGRAPH_BREAK = /(\r?\n[ \t]*\r?\n)/;

/**
 * MDX without its inline code. ESM blocks (paragraphs that open with import
 * or export) and {expressions} are JavaScript, so their template literals
 * are code that runs and stay. In prose, a code span runs from a run of
 * backticks to the next run as long, within its paragraph (``a `b` c``).
 */
function withoutInlineCode(text: string): string {
  return text
    .split(PARAGRAPH_BREAK)
    .map((part, i) => (i % 2 === 1 || /^\s*(import|export)\b/.test(part) ? part : proseWithoutCode(part)))
    .join("");
}

function proseWithoutCode(p: string): string {
  let out = "";
  let i = 0;
  while (i < p.length) {
    if (p[i] === "{") {
      const end = expressionEnd(p, i);
      if (end > i) {
        out += p.slice(i, end);
        i = end;
        continue;
      }
    } else if (p[i] === "`") {
      const run = backtickRun(p, i);
      const close = closingRun(p, i + run, run);
      if (close >= 0) {
        i = close + run;
        continue;
      }
      out += p.slice(i, i + run);
      i += run;
      continue;
    }
    out += p[i];
    i++;
  }
  return out;
}

function backtickRun(p: string, at: number): number {
  let n = 0;
  while (p[at + n] === "`") n++;
  return n;
}

/** Where the next run of exactly `n` backticks starts, or -1. */
function closingRun(p: string, from: number, n: number): number {
  for (let j = from; j < p.length; j++) {
    if (p[j] !== "`") continue;
    const run = backtickRun(p, j);
    if (run === n) return j;
    j += run - 1;
  }
  return -1;
}

/** The end of a `{…}` expression, its strings and template literals skipped; `start` when it never closes. */
function expressionEnd(p: string, start: number): number {
  let depth = 0;
  for (let j = start; j < p.length; j++) {
    const ch = p[j];
    if (ch === "'" || ch === '"' || ch === "`") {
      let k = j + 1;
      while (k < p.length && p[k] !== ch) k += p[k] === "\\" ? 2 : 1;
      j = k;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}" && --depth === 0) {
      return j + 1;
    }
  }
  return start;
}

/**
 * The parts of a file that can load a stylesheet. An MDX page imports with
 * ESM lines; its prose and code samples only talk about files.
 */
function loadingText(file: string, content: string): { refs: string; uses: string } {
  if (!/\.mdx$/i.test(file)) return { refs: content, uses: content };
  const code = content.replace(FENCE, "");
  const refs = code.split("\n").filter((line) => /^\s*(import|export)\b/.test(line)).join("\n");
  const uses = withoutInlineCode(code);
  return { refs, uses };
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
      // Unread, a file could hold the only link: judge nothing, as past MAX_FILES.
      if ((await stat(join(projectRoot, rel))).size > MAX_FILE_BYTES) return { unloaded: [] };
      const contained = await readContainedFile(
        projectRoot,
        join(projectRoot, rel),
        "utf-8",
      );
      if (contained === null) continue;
      content = contained;
    } catch {
      continue;
    }
    const { refs, uses } = loadingText(file, content);
    const { globs, named } = loadingGlobs(refs, file);
    for (const { path, re } of patterns) {
      if (path === file || referenced.has(path)) continue;
      if (references(named, file, path, re) || globLoads(globs, path)) referenced.add(path);
    }
    // Every token file is linked or imported somewhere: nothing left to judge.
    if (referenced.size === patterns.length) return { unloaded: [] };
    for (const m of uses.matchAll(/var\(\s*(--[\w-]+)|(\$[\w-]+)(?![\w-]|\s*:)/g)) {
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
