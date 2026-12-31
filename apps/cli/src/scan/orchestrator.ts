// apps/cli/src/scan/orchestrator.ts
import { readFileSync } from "node:fs";
import type { Component, DesignToken } from "@buoy-design/core";
import { parseDesignMd, designMdToTokens } from "@buoy-design/core";
import type { ScanCache } from "@buoy-design/scanners";
import type { BuoyConfig, SourcesConfig } from "../config/schema.js";
import { resolveDesignMd } from "../designmd/resolve.js";
import { withCssVariableAliases } from "./token-aliases.js";
import { resolveTokenAliases } from "@buoy-design/core";
import { assessTokenReach, tokenPaths, type UnloadedTokenFile } from "./token-reach.js";
import { minimatch } from "minimatch";

/**
 * Result of a scan operation
 */
export interface ScanResult {
  components: Component[];
  tokens: DesignToken[];
  errors: ScanError[];
  cacheStats?: { hits: number; misses: number };
  /**
   * Stylesheet token files nothing loads. Their tokens are left out of
   * `tokens` (no fix or agent scale may point at them) unless the Buoy config
   * names the file, in which case they are kept and ranked last.
   */
  unloadedTokenFiles?: UnloadedTokenFile[];
}

export interface ScanError {
  source: string;
  message: string;
  file?: string;
}

/**
 * Options for the scan orchestrator
 */
export interface ScanOrchestratorOptions {
  /**
   * Specific sources to scan. If empty, scans all enabled sources.
   */
  sources?: string[];

  /**
   * Callback for progress updates
   */
  onProgress?: (message: string) => void;

  /**
   * Specific files to scan. If provided, overrides include patterns in scanners.
   */
  files?: string[];
}

/**
 * All supported scanner source types
 */
export type ScannerSource =
  | "react"
  | "nextjs"
  | "vue"
  | "svelte"
  | "angular"
  | "webcomponent"
  | "templates"
  | "tokens"
  | "figma"
  | "storybook";

/**
 * Scanner definition for the registry pattern
 */
interface ScannerDefinition {
  source: ScannerSource;
  configKey: keyof SourcesConfig;
  scannerKey: string;
  resultType: "components" | "tokens";
  getOptions: (
    cfg: any,
    projectRoot: string,
    cache: ScanCache | undefined,
    files?: string[]
  ) => any;
  validate?: (cfg: any) => { valid: boolean; error?: string };
}

/**
 * Timeout wrapper for scanner.scan() calls.
 * Prevents hangs when a scanner encounters massive file trees.
 */
async function withScannerTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Scanner "${label}" timed out after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

/**
 * Registry of all scanner definitions - add new scanners here
 */
const SCANNER_REGISTRY: ScannerDefinition[] = [
  {
    source: "react",
    configKey: "react",
    scannerKey: "ReactComponentScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot, cache, files) => ({
      projectRoot,
      include: files?.length ? files : cfg.include,
      exclude: cfg.exclude,
      designSystemPackage: cfg.designSystemPackage,
      cache,
    }),
  },
  {
    source: "nextjs",
    configKey: "nextjs",
    scannerKey: "NextJSScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot, cache, files) => ({
      projectRoot,
      include: files?.length ? files : cfg.include,
      exclude: cfg.exclude,
      appRouter: cfg.appRouter,
      cssModules: cfg.cssModules,
      validateImage: cfg.validateImage,
      designSystemPackage: cfg.designSystemPackage,
      cache,
    }),
  },
  {
    source: "vue",
    configKey: "vue",
    scannerKey: "VueComponentScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot, cache, files) => ({
      projectRoot,
      include: files?.length ? files : cfg.include,
      exclude: cfg.exclude,
      cache,
    }),
  },
  {
    source: "svelte",
    configKey: "svelte",
    scannerKey: "SvelteComponentScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot, cache, files) => ({
      projectRoot,
      include: files?.length ? files : cfg.include,
      exclude: cfg.exclude,
      cache,
    }),
  },
  {
    source: "angular",
    configKey: "angular",
    scannerKey: "AngularComponentScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot, cache, files) => ({
      projectRoot,
      include: files?.length ? files : cfg.include,
      exclude: cfg.exclude,
      cache,
    }),
  },
  {
    source: "webcomponent",
    configKey: "webcomponent",
    scannerKey: "WebComponentScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot, cache, files) => ({
      projectRoot,
      include: files?.length ? files : cfg.include,
      exclude: cfg.exclude,
      framework: cfg.framework,
      cache,
    }),
  },
  {
    source: "templates",
    configKey: "templates",
    scannerKey: "TemplateScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot, cache, files) => ({
      projectRoot,
      include: files?.length ? files : cfg.include,
      exclude: cfg.exclude,
      templateType: cfg.type,
      cache,
    }),
  },
  {
    source: "tokens",
    configKey: "tokens",
    scannerKey: "TokenScanner",
    resultType: "tokens",
    getOptions: (cfg, projectRoot, cache) => ({
      projectRoot,
      files: cfg.files,
      cssVariablePrefix: cfg.cssVariablePrefix,
      cache,
    }),
  },
  {
    source: "figma",
    configKey: "figma",
    scannerKey: "FigmaComponentScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot) => ({
      projectRoot,
      accessToken: cfg.accessToken,
      fileKeys: cfg.fileKeys,
      componentPageName: cfg.componentPageName,
    }),
    validate: (cfg) => ({
      valid: !!(cfg?.accessToken && cfg?.fileKeys?.length > 0),
      error: "Figma scanner requires accessToken and at least one fileKey",
    }),
  },
  {
    source: "storybook",
    configKey: "storybook",
    scannerKey: "StorybookScanner",
    resultType: "components",
    getOptions: (cfg, projectRoot) => ({
      projectRoot,
      url: cfg.url,
      staticDir: cfg.staticDir,
    }),
  },
];

/**
 * Options for ScanOrchestrator constructor
 */
export interface ScanOrchestratorConstructorOptions {
  /** Scan cache for incremental scanning */
  cache?: ScanCache;
}

/**
 * Centralized scanner orchestration for all CLI commands.
 * Eliminates duplicate scanning logic across scan, status, ci, and drift commands.
 */
export class ScanOrchestrator {
  private config: BuoyConfig;
  private projectRoot: string;
  private cache: ScanCache | undefined;

  constructor(
    config: BuoyConfig,
    projectRoot: string = process.cwd(),
    options?: ScanOrchestratorConstructorOptions
  ) {
    this.config = config;
    this.projectRoot = projectRoot;
    this.cache = options?.cache;
  }

  /**
   * Get list of enabled sources from config
   */
  getEnabledSources(): ScannerSource[] {
    const sources: ScannerSource[] = [];

    // JS Frameworks
    if (this.config.sources.react?.enabled) sources.push("react");
    if (this.config.sources.nextjs?.enabled) sources.push("nextjs");
    if (this.config.sources.vue?.enabled) sources.push("vue");
    if (this.config.sources.svelte?.enabled) sources.push("svelte");
    if (this.config.sources.angular?.enabled) sources.push("angular");
    if (this.config.sources.webcomponent?.enabled) sources.push("webcomponent");

    // Templates
    if (this.config.sources.templates?.enabled) sources.push("templates");

    // Design tools
    if (this.config.sources.figma?.enabled) sources.push("figma");
    if (this.config.sources.storybook?.enabled) sources.push("storybook");
    if (this.config.sources.tokens?.enabled) sources.push("tokens");

    return sources;
  }

  /**
   * Scan all enabled sources or specific sources
   */
  async scan(options: ScanOrchestratorOptions = {}): Promise<ScanResult> {
    const result: ScanResult = {
      components: [],
      tokens: [],
      errors: [],
    };
    let totalCacheHits = 0;
    let totalCacheMisses = 0;

    // Determine sources to scan
    const sourcesToScan =
      options.sources && options.sources.length > 0
        ? (options.sources as ScannerSource[])
        : this.getEnabledSources();

    if (sourcesToScan.length === 0) {
      return result;
    }

    // Import scanners dynamically (lazy load)
    const scanners = await this.importScanners();

    // Scan each source
    for (const source of sourcesToScan) {
      options.onProgress?.(`Scanning ${source}...`);

      try {
        const sourceResult = await this.scanSource(source, scanners, options.files);
        result.components.push(...sourceResult.components);
        result.tokens.push(...sourceResult.tokens);
        result.errors.push(...sourceResult.errors);
        if (sourceResult.cacheStats) {
          totalCacheHits += sourceResult.cacheStats.hits;
          totalCacheMisses += sourceResult.cacheStats.misses;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push({ source, message });
      }
    }

    // Deduplicate components by source file path + component name
    // When multiple scanners find the same component (e.g., React + NextJS both
    // scanning a .tsx file), keep only the first occurrence. Fixes #5 and #12.
    const seenComponents = new Map<string, boolean>();
    result.components = result.components.filter(comp => {
      const path = 'path' in comp.source ? comp.source.path : '';
      const key = `${path}:${comp.name}`;
      if (seenComponents.has(key)) return false;
      seenComponents.set(key, true);
      return true;
    });

    // Deduplicate tokens by id
    const seenTokens = new Set<string>();
    result.tokens = result.tokens.filter(token => {
      if (seenTokens.has(token.id)) return false;
      seenTokens.add(token.id);
      return true;
    });

    // Add cache stats if cache was used
    if (this.cache) {
      result.cacheStats = { hits: totalCacheHits, misses: totalCacheMisses };
    }

    // DESIGN.md precedence: when a DESIGN.md exists at the project root, or
    // docs/DESIGN.md when the root file is absent, its tokens replace the
    // auto-discovered ones for owned categories (color/spacing/other). Other
    // categories (typography, shadow, etc.) are untouched. If DESIGN.md is
    // absent or fails to parse cleanly, behavior is unchanged.
    //
    // This step runs unconditionally — regardless of which `sources` were
    // explicitly requested. DESIGN.md represents design intent, and drift
    // detection benefits from that intent even when the caller only asked
    // for component scans (e.g. `scan({ sources: ["react"] })`). If you
    // need a path that strictly avoids touching DESIGN.md, gate the call
    // here on the source filter — but that has not been a real ask yet.
    const designMdResult = await this.applyDesignMdPrecedence(result.tokens);
    result.tokens = designMdResult.tokens;
    (result as ScanResult & { designMdApplied?: boolean }).designMdApplied =
      designMdResult.applied;

    // tokens.css_variables: give JSON token paths their CSS variable twins so
    // fixes and MCP answers name something a stylesheet can resolve.
    result.tokens = resolveTokenAliases(result.tokens);
    result.tokens = withCssVariableAliases(result.tokens, this.config.sources?.tokens?.cssVariables ?? this.config.sources?.tokens?.css_variables ?? this.config.tokens?.css_variables ?? this.config.tokens?.cssVariables);

    if (sourcesToScan.includes("tokens")) {
      const reach = await this.applyTokenReach(result.tokens);
      result.tokens = reach.tokens;
      if (reach.unloaded.length > 0) result.unloadedTokenFiles = reach.unloaded;
    }
    return result;
  }

  /**
   * Drop tokens from stylesheets nothing loads, so no fix or agent scale
   * points at a variable no page defines. A file the Buoy config names keeps
   * its tokens, after every loaded token, so an exact match from a loaded file
   * wins.
   */
  private async applyTokenReach(tokens: DesignToken[]): Promise<{ tokens: DesignToken[]; unloaded: UnloadedTokenFile[] }> {
    const { unloaded } = await assessTokenReach(this.projectRoot, tokens);
    if (unloaded.length === 0) return { tokens, unloaded };
    const cfg = this.config.sources.tokens;
    const namedPatterns = cfg && !cfg.discovered ? cfg.files ?? [] : [];
    const marked = unloaded.map((file) => ({
      ...file,
      named: namedPatterns.some((pattern) => pattern === file.path || minimatch(file.path, pattern)),
    }));
    const byPath = new Map(marked.map((file) => [file.path, file]));
    const loaded: DesignToken[] = [];
    const namedUnloaded: DesignToken[] = [];
    for (const token of tokens) {
      // A token a loaded file also defines (alsoDefinedIn) is loaded.
      const paths = tokenPaths(token);
      if (paths.length === 0 || paths.some((p) => !byPath.has(p))) loaded.push(token);
      else if (paths.some((p) => byPath.get(p)!.named)) namedUnloaded.push(token);
    }
    // A loaded definition wins outright: an unloaded file giving the same
    // name another value must not make the loaded token look like it varies.
    const loadedNames = new Set(loaded.map((token) => token.name));
    const extra = namedUnloaded.filter((token) => !loadedNames.has(token.name));
    return { tokens: [...loaded, ...extra], unloaded: marked };
  }

  /**
   * If a DESIGN.md exists at the project root, or docs/DESIGN.md when the
   * root file is absent, parse it and replace tokens of categories owned by
   * DESIGN.md (color, spacing, other) with the projection. Returns the
   * original tokens unchanged when no DESIGN.md is present, it is unreadable,
   * or it parses with errors.
   */
  private async applyDesignMdPrecedence(
    tokens: DesignToken[],
  ): Promise<{ tokens: DesignToken[]; applied: boolean }> {
    const resolved = resolveDesignMd(this.projectRoot);
    if (!resolved) return { tokens, applied: false };

    let source: string;
    try {
      source = readFileSync(resolved.absolutePath, "utf8");
    } catch {
      // Unreadable DESIGN.md (permissions, directory, etc.) must not crash scans.
      return { tokens, applied: false };
    }

    const parsed = parseDesignMd(source);

    // If parse produced errors, skip the precedence step (don't break scans
    // on a broken DESIGN.md).
    if (parsed.summary.errors > 0) return { tokens, applied: false };

    const designMdTokens = designMdToTokens(
      parsed.designSystem,
      resolved.relativePath,
    );
    if (designMdTokens.length === 0) return { tokens, applied: false };

    const ownedCategories = new Set<DesignToken["category"]>([
      "color",
      "spacing",
      "other",
    ]);

    const kept = tokens.filter((t) => !ownedCategories.has(t.category));
    return { tokens: [...kept, ...designMdTokens], applied: true };
  }

  /**
   * Scan only component sources (no tokens)
   */
  async scanComponents(
    options: ScanOrchestratorOptions = {},
  ): Promise<{ components: Component[]; errors: ScanError[] }> {
    const result = await this.scan({
      ...options,
      sources:
        options.sources?.filter((s) => s !== "tokens") ||
        this.getEnabledSources().filter((s) => s !== "tokens"),
    });

    return {
      components: result.components,
      errors: result.errors,
    };
  }

  /**
   * Scan only token sources
   */
  async scanTokens(
    options: Omit<ScanOrchestratorOptions, "sources"> = {},
  ): Promise<{ tokens: DesignToken[]; errors: ScanError[]; unloadedTokenFiles?: UnloadedTokenFile[] }> {
    const result = await this.scan({
      ...options,
      sources: ["tokens"],
    });

    return {
      tokens: result.tokens,
      errors: result.errors,
      ...(result.unloadedTokenFiles ? { unloadedTokenFiles: result.unloadedTokenFiles } : {}),
    };
  }

  /**
   * Import all scanner classes dynamically
   */
  private async importScanners() {
    const {
      ReactComponentScanner,
      NextJSScanner,
      VueComponentScanner,
      SvelteComponentScanner,
      AngularComponentScanner,
      WebComponentScanner,
      TemplateScanner,
      TokenScanner,
    } = await import("@buoy-design/scanners/git");

    const { FigmaComponentScanner } = await import("@buoy-design/scanners/figma");
    const { StorybookScanner } = await import("@buoy-design/scanners/storybook");

    return {
      ReactComponentScanner,
      NextJSScanner,
      VueComponentScanner,
      SvelteComponentScanner,
      AngularComponentScanner,
      WebComponentScanner,
      TemplateScanner,
      TokenScanner,
      FigmaComponentScanner,
      StorybookScanner,
    };
  }

  /**
   * Scan a specific source and return results using the scanner registry
   */
  private async scanSource(
    source: ScannerSource,
    scanners: Record<string, new (options: any) => { scan(): Promise<any> }>,
    files?: string[],
  ): Promise<ScanResult> {
    const result: ScanResult = {
      components: [],
      tokens: [],
      errors: [],
    };

    // Find scanner definition in registry
    const definition = SCANNER_REGISTRY.find((d) => d.source === source);
    if (!definition) return result;

    // Get config for this scanner
    const cfg = this.config.sources[definition.configKey];
    if (!cfg) return result;

    // Run validation if defined
    if (definition.validate) {
      const validation = definition.validate(cfg);
      if (!validation.valid) {
        result.errors.push({ source, message: validation.error! });
        return result;
      }
    }

    // Get scanner class and instantiate
    const ScannerClass = scanners[definition.scannerKey];
    if (!ScannerClass) return result;

    const options = definition.getOptions(cfg, this.projectRoot, this.cache, files);
    const scanner = new ScannerClass(options);

    // Wrap scanner.scan() with a timeout to prevent hangs
    let scanResult: any;
    try {
      scanResult = await withScannerTimeout(scanner.scan(), 90_000, definition.source);
    } catch (err) {
      if (err instanceof Error && err.message.includes("timed out")) {
        result.errors.push({
          source,
          message: `Scanner "${definition.source}" timed out after 90s — skipped`,
        });
        return result;
      }
      throw err;
    }

    // Collect results based on type
    if (definition.resultType === "components") {
      result.components.push(...scanResult.items);
    } else {
      result.tokens.push(...scanResult.items);
    }

    result.cacheStats = scanResult.cacheStats;
    this.collectErrors(result.errors, source, scanResult.errors);

    return result;
  }

  /**
   * Collect and format errors from scanner result
   */
  private collectErrors(
    target: ScanError[],
    source: string,
    errors: Array<{ message: string; file?: string }>,
  ): void {
    for (const err of errors) {
      target.push({
        source,
        message: err.message,
        file: err.file,
      });
    }
  }
}
