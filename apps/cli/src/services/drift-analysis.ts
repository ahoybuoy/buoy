// apps/cli/src/services/drift-analysis.ts
/**
 * DriftAnalysisService - Consolidated drift detection workflow
 *
 * Handles the common pattern of:
 * 1. Scanning components via ScanOrchestrator
 * 2. Running SemanticDiffEngine analysis
 * 3. Applying ignore rules from config
 * 4. Filtering against ignore list
 */

import { setAsideVendored, shadcnUiDirs } from "./vendored.js";
import type {
  DriftSignal,
  Severity,
  Component,
  DesignToken,
} from "@buoy-design/core";
import type { BuoyConfig } from "../config/schema.js";
import { ScanOrchestrator } from "../scan/orchestrator.js";
import { consolidateRepeatedPatterns } from "./repeated-patterns.js";
import { checkStylesheets, stylesheetIssuesToDrifts } from "./stylesheet-drift.js";
import { getSeverityWeight, classifyFileContext, countHardcodedValues, designValueTokens, findStringLiterals, type ExemptFileContext, type NotedValue } from "@buoy-design/core";
import { IntentJudge } from "./intent-judge.js";
import { readFileSync } from "fs";
import {
  TailwindScanner,
  ScanCache,
  extractStaticClassStrings,
} from "@buoy-design/scanners";
import {
  detectRepeatedPatterns,
  checkVariantConsistency,
  checkExampleCompliance,
  detectTokenUtilities,
  checkTokenUtilityUsage,
  type ClassOccurrence,
} from "@buoy-design/core";
import { glob } from "glob";
import { minimatch } from "minimatch";
import { readFile } from "fs/promises";
import { existsSync } from "fs";
import { dirname, extname, resolve } from "path";
import type { UnloadedTokenFile } from "../scan/token-reach.js";

/**
 * Finding types that proved unreliable in the 2026-09 audit of six well-known
 * codebases, so they are off unless a repo opts in via
 * `drift.types.<type>.enabled: true`:
 * - unused-component: 9 to 11 of every 12 sampled were used (lazy routes,
 *   re-exports, `Sidebar.Item` parts, email templates rendered by name)
 * - semantic-mismatch: flagged every component for having its own props type
 * - naming-inconsistency: flagged dot-notation parts, Storybook's `Story_`, and
 *   numbers whose name contains "Click"
 * - unused-token: 5 to 9 of every 10 sampled were used from JS theme objects,
 *   other stylesheets or editor themes, which a var() search cannot see
 */
export const OPT_IN_DRIFT_TYPES = new Set(["unused-component", "semantic-mismatch", "naming-inconsistency", "unused-token"]);


export function isDriftTypeEnabled(config: BuoyConfig, type: string): boolean {
  const configured = (config.drift?.types as Record<string, { enabled?: boolean }> | undefined)?.[type]?.enabled;
  if (OPT_IN_DRIFT_TYPES.has(type)) return configured === true;
  return configured !== false;
}

/** Content-aware file classification (email imports, SVG-only files), cached per path. */
/** Truthy stand-in for "skip this value" where a scanner expects intent evidence. */
const SKIPPED = { kind: "allowlisted" as const, reason: "skipped" };

/** 1-based line of a hardcoded value's location: `line 12`, `src/a.tsx:12` or `src/a.tsx:12:4`. */
export function lineOfLocation(location: string): number | null {
  const m = /\bline (\d+)/.exec(location) ?? /:(\d+)(?::\d+)?$/.exec(location);
  return m ? parseInt(m[1]!, 10) : null;
}

/** A copy of the component without the values its source marks as deliberate. */
export function withoutDeliberateValues(component: Component, judge: IntentJudge): Component {
  const values = component.metadata.hardcodedValues;
  const path = "path" in component.source ? component.source.path : undefined;
  if (!values?.length || !path) return component;
  // Judge every place the value is written: the first and each repeat
  // (alsoAt). A repeat can be explained, or the only one in --staged scope.
  let changed = false;
  const kept = values.flatMap((v) => {
    const written = [v.location, ...(v.alsoAt ?? [])];
    const counted = written.flatMap((location, i) => {
      const line = lineOfLocation(location);
      return line === null || !judge.skip(path, line, { property: v.property, value: v.value }) ? [i] : [];
    });
    if (counted.length === written.length) return [v];
    changed = true;
    if (counted.length === 0) return [];
    const [location, ...alsoAt] = counted.map((i) => written[i]!) as [string, ...string[]];
    const { alsoAt: _previous, elements, elementsAt, ...rest } = v;
    // Keep only the elements of the places left, so contrast cannot pair a
    // kept foreground with the background of an element whose write was dropped.
    const keptAt = elementsAt ? counted.map((i) => elementsAt[i] ?? []) : undefined;
    const keptElements = keptAt ? [...new Set(keptAt.flat())] : elements;
    return [{
      ...rest,
      location,
      ...(keptElements?.length ? { elements: keptElements } : {}),
      ...(alsoAt.length ? { alsoAt } : {}),
      ...(alsoAt.length && keptAt ? { elementsAt: keptAt } : {}),
    }];
  });
  if (!changed) return component;
  return { ...component, metadata: { ...component.metadata, hardcodedValues: kept.length ? kept : undefined } };
}

/** Every exclude glob configured on an enabled source in .buoy.yaml. */
export function configuredExcludes(config: BuoyConfig): string[] {
  const globs = new Set<string>();
  for (const source of Object.values(config.sources ?? {})) {
    if (!source || typeof source !== "object") continue;
    const { enabled, exclude } = source as { enabled?: boolean; exclude?: unknown };
    if (enabled === false || !Array.isArray(exclude)) continue;
    for (const pattern of exclude) if (typeof pattern === "string") globs.add(pattern);
  }
  return [...globs];
}

export function createFileClassifier(projectRoot: string): (path: string) => ExemptFileContext | null {
  const cache = new Map<string, ExemptFileContext | null>();
  return (path: string) => {
    if (cache.has(path)) return cache.get(path)!;
    let content: string | undefined;
    try {
      content = readFileSync(resolve(projectRoot, path), "utf-8");
    } catch {
      content = undefined;
    }
    const result = classifyFileContext(path, content);
    cache.set(path, result);
    return result;
  };
}

export interface DriftAnalysisOptions {
  /**
   * Only report hardcoded values on these lines (repo-relative path -> 1-based
   * lines), e.g. the staged hunks. Other drift types keep their file-level rules.
   */
  changedLines?: Map<string, Set<number>>;
  /** Callback for progress updates */
  onProgress?: (message: string) => void;
  /** Include ignored drifts (default: false) */
  includeIgnored?: boolean;
  /** Filter by minimum severity */
  minSeverity?: Severity;
  /** Filter by drift type */
  filterType?: string;
  /** Scan cache for incremental scanning */
  cache?: ScanCache;
  /** Enable variant consistency checking (Phase 4.1) */
  checkVariants?: boolean;
  /** Enable token utility detection (Phase 4.2) */
  checkTokenUtilities?: boolean;
  /** Enable example compliance checking (Phase 4.3) */
  checkExamples?: boolean;
}

export interface DriftAnalysisResult {
  /** All drifts after filtering */
  drifts: DriftSignal[];
  /** Components that were scanned */
  components: Component[];
  /** Design tokens found during the scan (designValueTokens: not union members that only name a choice) */
  tokenCount: number;
  /** Tokens found during the scan, used by safe-fix workflows. */
  tokens: DesignToken[];
  /** Token stylesheets nothing loads (kept in `tokens` only when the config names them). */
  unloadedTokenFiles: UnloadedTokenFile[];
  /** Number of drifts filtered out by ignore list */
  ignoredCount: number;
  /**
   * Values the code says are deliberate (a comment, a 2-3px nudge, or the
   * commit that added them). Left out of drifts and the score, listed here.
   */
  noted: NotedValue[];
  /** Summary counts by severity */
  summary: {
    total: number;
    /** Hardcoded values, one per occurrence; `total` counts signals. */
    hardcodedValues: number;
    critical: number;
    warning: number;
    info: number;
  };
}

/**
 * Severity order for filtering and sorting (0 = lowest, 2 = highest)
 * Use getSeverityWeight from @buoy-design/core for consistent ordering
 */
const SEVERITY_ORDER: Record<Severity, number> = {
  info: 0,
  warning: 1,
  critical: 2,
};

/**
 * Calculate summary counts for drift signals
 */
export function calculateDriftSummary(drifts: DriftSignal[]): {
  total: number;
  /** Hardcoded values, one per occurrence; `total` counts signals, which group a file's values. */
  hardcodedValues: number;
  critical: number;
  warning: number;
  info: number;
} {
  return {
    total: drifts.length,
    hardcodedValues: countHardcodedValues(drifts),
    critical: drifts.filter((d) => d.severity === "critical").length,
    warning: drifts.filter((d) => d.severity === "warning").length,
    info: drifts.filter((d) => d.severity === "info").length,
  };
}

/**
 * Determine if drifts exceed a severity threshold
 */
export function hasDriftsAboveThreshold(
  drifts: DriftSignal[],
  failOn: Severity | "none",
): boolean {
  if (failOn === "none") return false;
  const threshold = SEVERITY_ORDER[failOn] ?? SEVERITY_ORDER.critical;
  return drifts.some((d) => SEVERITY_ORDER[d.severity] >= threshold);
}

/**
 * Sort drifts by severity (critical first)
 */
export function sortDriftsBySeverity(drifts: DriftSignal[]): DriftSignal[] {
  return [...drifts].sort(
    (a, b) => getSeverityWeight(b.severity) - getSeverityWeight(a.severity),
  );
}

/**
 * Shared filter fields used by ignore, promote, and enforce rules.
 * All fields optional — multiple = AND logic.
 */
export interface DriftRuleFilter {
  type?: string;
  severity?: string;
  file?: string;
  component?: string;
  token?: string;
  value?: string;
}

/**
 * Apply ignore rules from config to filter out matching drifts.
 * Each rule can filter by type, file (glob), component (regex),
 * token (regex), and/or value (regex). Multiple fields = AND.
 * Multiple rules = OR (any rule can ignore a drift).
 */
export function applyIgnoreRules(
  drifts: DriftSignal[],
  ignoreRules: BuoyConfig["drift"]["ignore"],
  onWarning?: (message: string) => void,
): DriftSignal[] {
  if (ignoreRules.length === 0) return drifts;

  return drifts.filter((d) => {
    // Keep drift if NO rule matches it (rules are OR'd)
    for (const rule of ignoreRules) {
      if (ruleMatches(d, rule, onWarning, { fileNameAnywhere: true })) return false;
    }
    return true;
  });
}

/**
 * Apply promote rules — elevate severity of matching drifts.
 * Each rule specifies filter dimensions + `to` (target severity).
 * Multiple rules = OR (first match wins).
 */
export function applyPromoteRules(
  drifts: DriftSignal[],
  rules: Array<DriftRuleFilter & { to: Severity; reason: string }>,
  onWarning?: (message: string) => void,
): DriftSignal[] {
  if (rules.length === 0) return drifts;

  return drifts.map((d) => {
    for (const rule of rules) {
      if (ruleMatches(d, rule, onWarning)) {
        return { ...d, severity: rule.to };
      }
    }
    return d;
  });
}

/**
 * Apply enforce rules — always set matching drifts to critical.
 * Delegates to applyPromoteRules with `to: 'critical'`.
 */
export function applyEnforceRules(
  drifts: DriftSignal[],
  rules: Array<DriftRuleFilter & { reason: string }>,
  onWarning?: (message: string) => void,
): DriftSignal[] {
  if (rules.length === 0) return drifts;

  const promoteRules = rules.map((rule) => ({
    ...rule,
    to: "critical" as Severity,
  }));
  return applyPromoteRules(drifts, promoteRules, onWarning);
}

function ruleMatches(
  d: DriftSignal,
  rule: DriftRuleFilter,
  onWarning?: (message: string) => void,
  options: { fileNameAnywhere?: boolean } = {},
): boolean {
  const { type, severity, file, component, token, value } = rule;

  // Rule with no filter dimensions does nothing
  if (!type && !severity && !file && !component && !token && !value)
    return false;

  // All specified dimensions must match (AND logic)
  if (type && d.type !== type) return false;
  if (severity && d.severity !== severity) return false;

  if (file) {
    // Strip line (and column) from location: "Button.tsx:42:4" → "Button.tsx"
    const loc = d.source.location.replace(/(:\d+){1,2}$/, "");
    // In an ignore rule, a pattern with no folder anywhere in it
    // (`Button.tsx`, `*.css`) matches by file name in any folder, as in
    // .gitignore and in the cloud reviewer: PR comments name files without
    // their folder. Any "/" (also inside braces) keeps the pattern anchored.
    // Promote and enforce rules stay anchored, so an existing `*.tsx`
    // enforce rule does not start failing checks on nested files.
    const matchBase = options.fileNameAnywhere === true && !file.includes("/");
    if (!minimatch(loc, file, { matchBase })) return false;
  }

  if (component) {
    if (d.source.entityType !== "component") return false;
    try {
      if (!new RegExp(component).test(d.source.entityName)) return false;
    } catch {
      onWarning?.(
        `Invalid regex "${component}" in ignore rule component field, skipping`,
      );
      return false;
    }
  }

  if (token) {
    if (d.source.entityType !== "token") return false;
    try {
      if (!new RegExp(token).test(d.source.entityName)) return false;
    } catch {
      onWarning?.(
        `Invalid regex "${token}" in ignore rule token field, skipping`,
      );
      return false;
    }
  }

  if (value) {
    const actual = d.details.actual != null ? String(d.details.actual) : "";
    try {
      if (!new RegExp(value).test(actual)) return false;
    } catch {
      onWarning?.(
        `Invalid regex "${value}" in ignore rule value field, skipping`,
      );
      return false;
    }
  }

  return true;
}

function extractTailwindSemanticTokenNameLocal(
  classToken: string,
): string | null {
  const core = classToken.split(":").pop()?.trim() ?? "";
  if (!core) return null;

  const normalizedCore = core.replace(/^!/, "").replace(/^-/, "");
  if (!normalizedCore) return null;

  const withoutOpacity = normalizedCore.replace(/\/[a-zA-Z0-9.[\]-]+$/, "");
  const match = withoutOpacity.match(
    /^(?:bg|text|border|ring|fill|stroke|outline|caret|accent|from|via|to)-([a-zA-Z0-9_-]+)$/,
  );
  if (!match?.[1]) return null;

  const value = match[1];
  if (
    /^(transparent|current|black|white|inherit)$/.test(value) ||
    /^[a-z]+-\d{2,3}$/.test(value) ||
    /^\[[^\]]+\]$/.test(value)
  ) {
    return null;
  }

  return value;
}

function extractNamedObjectBlocks(content: string, key: string): string[] {
  const results: string[] = [];
  const patterns = [
    new RegExp(`${key}\\s*:\\s*\\{`, "g"),
    new RegExp(`['"]${key}['"]\\s*:\\s*\\{`, "g"),
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const openBraceIndex = match.index + match[0].length - 1;
      const block = extractBalancedBracesContent(content, openBraceIndex);
      if (block != null) results.push(block);
    }
  }

  return results;
}

function extractBalancedBracesContent(
  content: string,
  openBraceIndex: number,
): string | null {
  if (content[openBraceIndex] !== "{") return null;
  let depth = 0;
  for (let i = openBraceIndex; i < content.length; i++) {
    const ch = content[i];
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (depth === 0) {
      return content.slice(openBraceIndex + 1, i);
    }
  }
  return null;
}

function parseColorObjectAliases(
  colorsBlock: string,
): Map<string, Set<string>> {
  const aliases = new Map<string, Set<string>>();

  // First parse one-level nested scales (e.g., surface: { DEFAULT: "var(--surface)" ... })
  const nestedPattern = /['"]?([a-zA-Z0-9_-]+)['"]?\s*:\s*\{/g;
  let nestedMatch: RegExpExecArray | null;
  while ((nestedMatch = nestedPattern.exec(colorsBlock)) !== null) {
    const parent = nestedMatch[1]!;
    const openBraceIndex = nestedMatch.index + nestedMatch[0].length - 1;
    const nestedContent = extractBalancedBracesContent(
      colorsBlock,
      openBraceIndex,
    );
    if (!nestedContent) continue;

    const nestedStart = openBraceIndex;
    const nestedEnd = nestedStart + nestedContent.length + 2; // braces

    const kvPattern = /['"]?([a-zA-Z0-9_-]+)['"]?\s*:\s*["'`]([^"'`]+)["'`]/g;
    let kv: RegExpExecArray | null;
    while ((kv = kvPattern.exec(nestedContent)) !== null) {
      const child = kv[1]!;
      const value = kv[2]!;
      const refs = extractCssVarRefs(value);
      if (refs.length === 0) continue;
      const semantic = child === "DEFAULT" ? parent : `${parent}-${child}`;
      for (const ref of refs) addAlias(aliases, semantic, ref);
    }

    // Skip over nested object contents so top-level string scan doesn't double-process nested entries.
    nestedPattern.lastIndex = nestedEnd;
  }

  // Top-level direct string colors (e.g., background: "var(--surface)")
  const topLevelPattern =
    /['"]?([a-zA-Z0-9_-]+)['"]?\s*:\s*["'`]([^"'`]+)["'`]/g;
  let top: RegExpExecArray | null;
  while ((top = topLevelPattern.exec(colorsBlock)) !== null) {
    const semantic = top[1]!;
    const value = top[2]!;
    const refs = extractCssVarRefs(value);
    if (refs.length === 0) continue;
    for (const ref of refs) addAlias(aliases, semantic, ref);
  }

  return aliases;
}

function extractCssVarRefs(value: string): string[] {
  const refs: string[] = [];
  const pattern = /var\(\s*--([a-zA-Z0-9_-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) {
    if (match[1]) refs.push(match[1]);
  }
  return refs;
}

function addAlias(
  map: Map<string, Set<string>>,
  semantic: string,
  tokenName: string,
): void {
  let bucket = map.get(semantic);
  if (!bucket) {
    bucket = new Set<string>();
    map.set(semantic, bucket);
  }
  bucket.add(tokenName);
}

/**
 * Apply severity filter to drifts
 */
export function filterBySeverity(
  drifts: DriftSignal[],
  minSeverity: Severity,
): DriftSignal[] {
  const minLevel = SEVERITY_ORDER[minSeverity] ?? 0;
  return drifts.filter((d) => SEVERITY_ORDER[d.severity] >= minLevel);
}

/**
 * Apply type filter to drifts
 */
export function filterByType(
  drifts: DriftSignal[],
  type: string,
): DriftSignal[] {
  return drifts.filter((d) => d.type === type);
}

/**
 * Apply per-type severity overrides from config
 */
export function applySeverityOverrides(
  drifts: DriftSignal[],
  overrides: BuoyConfig["drift"]["severity"],
): DriftSignal[] {
  if (!overrides || Object.keys(overrides).length === 0) return drifts;
  return drifts.map((d) => {
    const override = overrides[d.type];
    return override ? { ...d, severity: override } : d;
  });
}

// Entry point file patterns - these components are rendered by the framework
// router, not imported by other components, so they should never be flagged as unused
const ENTRY_POINT_PATTERNS = [
  /\/pages?\//, // Next.js pages/ or page.tsx
  /\/app\/.*page\./, // Next.js App Router page.tsx
  /\/app\/.*layout\./, // Next.js App Router layout.tsx
  /\/app\/.*loading\./, // Next.js App Router loading.tsx
  /\/app\/.*error\./, // Next.js App Router error.tsx
  /\/app\/.*not-found\./, // Next.js App Router not-found.tsx
  /\/app\/.*template\./, // Next.js App Router template.tsx
  /\/routes?\//, // Remix/SvelteKit routes
  /\/\+page\./, // SvelteKit +page.svelte
  /\/\+layout\./, // SvelteKit +layout.svelte
  /\/\+error\./, // SvelteKit +error.svelte
  /\/\+server\./, // SvelteKit +server.ts
  /\/views?\//, // Vue views directory
  /\/screens?\//, // React Native screens
  /\.astro$/, // Astro page/layout components are auto-routed
  /\/(app|main|index)\.(tsx|jsx)$/, // App root / main entry / index component files
  /\/_app\./, // Next.js custom App
  /\/_document\./, // Next.js custom Document
  /\/root\./, // Remix root
  /\/entry\./, // Entry files
];

function isEntryPointComponent(component: Component): boolean {
  const source = component.source;
  // Only file-based sources (react, vue, svelte) have a path field
  if (source.type === "figma" || source.type === "storybook") return false;
  // Prefix with "/" so regexes match both "app/foo/page.tsx" and "/app/foo/page.tsx"
  const location = `/${source.path || ""}`;
  return ENTRY_POINT_PATTERNS.some((pattern) => pattern.test(location));
}

/**
 * Known CSS variable prefixes that are framework-internal implementation details.
 * Users override these for configuration but never reference them via var() directly.
 * Flagging them as "unused tokens" is a false positive.
 */
const FRAMEWORK_INTERNAL_PREFIXES: Record<string, string[]> = {
  // Tailwind CSS — utility internals and plugin variables
  tailwind: [
    "--tw-", // all Tailwind internals (ring, shadow, gradient, transform, filter, prose, etc.)
  ],
  // Radix UI — component internal sizing/animation variables
  radix: ["--radix-"],
  // Chakra UI — generated theme CSS variables
  chakra: ["--chakra-"],
  // Mantine — theme system variables
  mantine: ["--mantine-"],
  // Material UI — theme CSS variables
  mui: ["--mui-", "--md-", "--joy-"],
  // Ant Design — component theme variables
  antd: ["--ant-"],
};

/**
 * Check if a token name matches a known framework-internal CSS variable prefix.
 * These tokens are consumed by the framework itself, not by user components.
 */
function isFrameworkInternalToken(
  tokenName: string,
  detectedFrameworks: Set<string>,
): boolean {
  const name = tokenName.startsWith("--") ? tokenName : `--${tokenName}`;

  for (const [framework, prefixes] of Object.entries(
    FRAMEWORK_INTERNAL_PREFIXES,
  )) {
    // Match detected framework names loosely (e.g., "tailwindcss" matches "tailwind")
    const isDetected = [...detectedFrameworks].some(
      (f) => f.includes(framework) || framework.includes(f),
    );
    if (!isDetected) continue;

    for (const prefix of prefixes) {
      if (name.startsWith(prefix)) return true;
    }
  }

  return false;
}

/**
 * DriftAnalysisService - Main entry point for drift detection
 */
export class DriftAnalysisService {
  constructor(
    private config: BuoyConfig,
    private projectRoot: string = process.cwd(),
  ) {}

  /**
   * Run full drift analysis pipeline
   */
  async analyze(
    options: DriftAnalysisOptions = {},
  ): Promise<DriftAnalysisResult> {
    const {
      onProgress,
      includeIgnored,
      minSeverity,
      filterType,
      cache,
      checkVariants,
      checkTokenUtilities,
      checkExamples,
    } = options;

    // Step 1: Scan components
    onProgress?.("Scanning components...");
    const orchestrator = new ScanOrchestrator(this.config, this.projectRoot, {
      cache,
    });
    const { components } = await orchestrator.scanComponents({
      onProgress,
    });

    // Step 2: Scan tokens (before analysis, so suggestions can be generated)
    onProgress?.("Scanning tokens...");
    const { tokens: scannedTokens, unloadedTokenFiles } = await orchestrator.scanTokens({
      onProgress,
    });

    // Step 2.05: Set aside values the code says are deliberate, before any
    // finding is built from them, so messages and counts never include them.
    const judge = new IntentJudge(this.projectRoot, {
      history: this.config.drift?.history !== false,
      scope: options.changedLines,
    });
    const judgedComponents = components.map((component) => withoutDeliberateValues(component, judge));

    // Step 2.1: Run semantic diff analysis
    onProgress?.("Analyzing drift...");
    const { SemanticDiffEngine } = await import("@buoy-design/core/analysis");
    const engine = new SemanticDiffEngine();
    const diffResult = engine.analyzeComponents(judgedComponents, {
      checkDeprecated: true,
      checkNaming: isDriftTypeEnabled(this.config, "naming-inconsistency"),
      checkDocumentation: true,
      checkAccessibility: true,
      availableTokens: scannedTokens,
      classifyFile: createFileClassifier(this.projectRoot),
    });

    let drifts: DriftSignal[] = applySeverityOverrides(
      diffResult.drifts,
      this.config.drift.severity,
    );

    // Step 2.2: Check framework sprawl
    onProgress?.("Checking for framework sprawl...");
    const { ProjectDetector } = await import("../detect/project-detector.js");
    const detector = new ProjectDetector(this.projectRoot);
    const projectInfo = await detector.detect();
    if (projectInfo.frameworks.length > 0) {
      const sprawlDrift = engine.checkFrameworkSprawl(
        projectInfo.frameworks.map((f) => ({
          name: f.name,
          version: f.version,
        })),
      );
      if (sprawlDrift) {
        drifts.push(
          ...applySeverityOverrides([sprawlDrift], this.config.drift.severity),
        );
        onProgress?.(
          `Framework sprawl detected: ${projectInfo.frameworks.map((f) => f.name).join(", ")}`,
        );
      }
    }

    // Step 2.3: Scan for unused components and tokens
    onProgress?.("Scanning for unused components and tokens...");
    const { collectUsages } = await import("@buoy-design/core");
    const usageGlobs = this.getUsageCollectorGlobs();

    const componentNames = components.map((c) => c.name);
    const tokenNames = scannedTokens.map((t) => t.name);

    const usageResult = await collectUsages({
      projectRoot: this.projectRoot,
      include: usageGlobs.include,
      exclude: usageGlobs.exclude,
      knownComponents: componentNames,
      knownTokens: tokenNames,
    });

    // Build usage count maps
    const componentUsageMap = new Map<string, number>();
    for (const cu of usageResult.componentUsages) {
      componentUsageMap.set(
        cu.componentName,
        (componentUsageMap.get(cu.componentName) || 0) + 1,
      );
    }

    const tokenUsageMap = new Map<string, number>();
    for (const tu of usageResult.tokenUsages) {
      tokenUsageMap.set(
        tu.tokenName,
        (tokenUsageMap.get(tu.tokenName) || 0) + 1,
      );
    }

    // Tailwind semantic aliases may map class names to differently named CSS vars
    // via imported presets (e.g., bg-background -> var(--surface)).
    await this.applyTailwindConfigAliasUsages(tokenUsageMap);

    // Fix 2: Count barrel file re-exports as usage
    // Components re-exported from barrel files (index.ts) are part of the public API
    await this.scanBarrelReExports(componentUsageMap);

    // Fix 3: Count dynamic imports as usage
    // React.lazy(() => import('./Component')) and next/dynamic patterns
    await this.scanDynamicImports(componentUsageMap);

    // Fix 4: Count Vue/Svelte template component references as usage
    // <MyComponent /> in .vue and .svelte template blocks
    await this.scanTemplateComponentUsage(componentUsageMap, componentNames);

    // Fix 5: Count Vue auto-registration patterns as usage
    // app.component('MyComponent', ...) and Vue.component('MyComponent', ...)
    await this.scanAutoRegistration(componentUsageMap);

    // Fix 6: Count Angular NgModule declarations as usage
    // @NgModule({ declarations: [ButtonComponent, ...] })
    await this.scanNgModuleDeclarations(componentUsageMap);

    // Fix 7: Count Storybook story file imports as usage
    // Button.stories.tsx importing { Button } means Button is documented/tested
    await this.scanStoryFileUsages(componentUsageMap);

    // Fix 8: Count Lit/Web Component registrations as usage
    await this.scanWebComponentRegistrations(componentUsageMap);

    // Fix 9: Treat Nuxt components/ dir as auto-imported
    const componentNameSet = new Set(componentNames);
    await this.scanNuxtAutoImports(componentUsageMap, componentNameSet);

    // Fix 10: Count test file imports as usage
    // Components imported in .test.tsx/.spec.tsx are actively maintained
    await this.scanTestFileUsages(componentUsageMap);

    // Fix 11: Count HOC/wrapper patterns as usage
    // forwardRef(Component), memo(Component), styled(Component), withXxx(Component)
    await this.scanHOCWrapperUsages(componentUsageMap);

    // Fix 12: Component library detection — if package.json exports components,
    // all exported components are the product's public API
    await this.scanPackageExports(componentUsageMap);

    // Fix 13: Detect components passed as values (props, object properties, arguments)
    // e.g. transition={DialogTransition} or { toolbarAccount: AccountPopover }
    await this.scanComponentAsValueUsages(componentUsageMap, componentNames);

    // Fix 1: Exempt entry point components (pages, routes, layouts)
    // These are rendered by the framework router, not imported by other components
    const nonEntryPointComponents = components.filter(
      (c) => !isEntryPointComponent(c),
    );

    // Check for unused components (excluding entry points). Opt-in: see
    // OPT_IN_DRIFT_TYPES for why.
    const unusedComponentDrifts = isDriftTypeEnabled(this.config, "unused-component")
      ? engine.checkUnusedComponents(nonEntryPointComponents, componentUsageMap)
      : [];
    if (unusedComponentDrifts.length > 0) {
      drifts.push(
        ...applySeverityOverrides(
          unusedComponentDrifts,
          this.config.drift.severity,
        ),
      );
      onProgress?.(`Found ${unusedComponentDrifts.length} unused components`);
    }

    // Filter out framework-internal tokens before unused check.
    // These are CSS variables consumed by the framework itself (e.g., --tw-ring-color,
    // --tw-prose-body) — users override them for configuration but never reference
    // them directly via var(). Flagging them as "unused" is a false positive.
    const detectedNames = new Set(
      projectInfo.frameworks.map((f) => f.name.toLowerCase()),
    );
    // Tailwind and CSS libraries are source configs, not component frameworks — detect from config/deps/tokens
    if (this.config.sources.tailwind?.enabled) detectedNames.add("tailwind");
    for (const tokenFile of projectInfo.tokens) {
      detectedNames.add(tokenFile.type.toLowerCase());
    }
    if (projectInfo.designSystem) {
      detectedNames.add(projectInfo.designSystem.type.toLowerCase());
    }
    // Union members that name a choice ('open' in `type Status`) are not
    // tokens anyone references; "never used" would be noise.
    const userTokens = designValueTokens(scannedTokens).filter(
      (t) => !isFrameworkInternalToken(t.name, detectedNames),
    );

    // Check for unused tokens
    const unusedTokenDrifts = isDriftTypeEnabled(this.config, "unused-token")
      ? engine.checkUnusedTokens(userTokens, tokenUsageMap)
      : [];
    if (unusedTokenDrifts.length > 0) {
      drifts.push(
        ...applySeverityOverrides(
          unusedTokenDrifts,
          this.config.drift.severity,
        ),
      );
      onProgress?.(`Found ${unusedTokenDrifts.length} unused tokens`);
    }

    // Step 2.4: Cross-source comparison (orphaned-component, orphaned-token, value-divergence)
    const { classifyComponents, classifyTokens, dropStorylessComponents } =
      await import("./source-classifier.js");
    const canonicalPatterns = this.config.sources.tokens?.canonical ?? [];
    const classifiedComponents = classifyComponents(components);
    // Name-only union members hold no value to compare: as orphans they
    // would cut token health for tokens no count includes.
    const classifiedTokens = classifyTokens(designValueTokens(scannedTokens), canonicalPatterns);

    if (
      classifiedComponents.canonical.length > 0 &&
      classifiedComponents.code.length > 0
    ) {
      onProgress?.(
        `Comparing ${classifiedComponents.code.length} code components against ${classifiedComponents.canonical.length} design components...`,
      );
      const componentDiff = engine.compareComponents(
        classifiedComponents.code,
        classifiedComponents.canonical,
      );
      const { drifts: componentDrifts, withoutStory } = dropStorylessComponents(
        componentDiff.drifts,
        componentDiff.orphanedSource,
        classifiedComponents.canonical,
        Boolean(this.config.sources.figma?.enabled),
      );
      if (withoutStory > 0) {
        onProgress?.(
          `${withoutStory} code components have no Storybook story (not reported: no Figma source)`,
        );
      }
      if (componentDrifts.length > 0) {
        drifts.push(
          ...applySeverityOverrides(
            componentDrifts,
            this.config.drift.severity,
          ),
        );
        onProgress?.(
          `Found ${componentDrifts.length} cross-source component issues`,
        );
      }
    }

    // Compared only when the code holds a value token. With none (no code
    // tokens at all, or only name-only union members) there is no
    // implementation to compare with: every canonical token would read "not
    // implemented", though the code may use the canonical file itself.
    if (
      classifiedTokens.canonical.length > 0 &&
      classifiedTokens.code.length > 0
    ) {
      onProgress?.(
        `Comparing ${classifiedTokens.code.length} code tokens against ${classifiedTokens.canonical.length} design tokens...`,
      );
      const tokenDiff = engine.compareTokens(
        classifiedTokens.code,
        classifiedTokens.canonical,
      );
      if (tokenDiff.drifts.length > 0) {
        drifts.push(
          ...applySeverityOverrides(
            tokenDiff.drifts,
            this.config.drift.severity,
          ),
        );
        onProgress?.(
          `Found ${tokenDiff.drifts.length} cross-source token issues`,
        );
      }
    }

    // Step 2.5: Run Tailwind arbitrary value detection. React files can
    // carry arbitrary classes even when Tailwind is not a declared dependency.
    // An explicit `tailwind.enabled: false` stays off.
    const tailwind = this.config.sources.tailwind;
    const tailwindOptOut = tailwind?.enabled === false;
    const arbitrarySource = tailwindOptOut
      ? undefined
      : tailwind?.enabled
        ? tailwind
        : this.config.sources.react?.enabled
          ? this.config.sources.react
          : this.config.sources.nextjs?.enabled
            ? this.config.sources.nextjs
            : undefined;
    if (arbitrarySource) {
      onProgress?.("Scanning for Tailwind arbitrary values...");
      const include = "files" in arbitrarySource ? arbitrarySource.files : arbitrarySource.include;
      const tailwindScanner = new TailwindScanner({
        projectRoot: this.projectRoot,
        include,
        exclude: arbitrarySource.exclude,
        detectArbitraryValues: true,
        designTokens: scannedTokens,
        judge: (file, line, fullClass, lines) =>
          judge.skip(file, line, { value: fullClass, fullClass }, lines) ? SKIPPED : null,
      });

      const tailwindResult = await tailwindScanner.scan();
      if (tailwindResult.drifts.length > 0) {
        drifts = [
          ...drifts,
          ...applySeverityOverrides(
            tailwindResult.drifts,
            this.config.drift.severity,
          ),
        ];
        onProgress?.(
          `Found ${tailwindResult.drifts.length} Tailwind arbitrary value issues`,
        );
      }
    }

    // Step 2.55: Hardcoded values in stylesheets and <style> blocks, with the
    // same per-line rules the agent hook and PR reviews apply.
    if (isDriftTypeEnabled(this.config, "hardcoded-value")) {
      onProgress?.("Checking stylesheets...");
      const stylesheetDrifts = stylesheetIssuesToDrifts(
        await checkStylesheets(this.projectRoot, scannedTokens, configuredExcludes(this.config), judge),
        this.projectRoot,
      );
      drifts.push(...applySeverityOverrides(stylesheetDrifts, this.config.drift.severity));
    }

    // Step 2.6: Repeated pattern detection (always-on, opt-out via config)
    const repeatedPatternConfig = (this.config.drift?.types?.[
      "repeated-pattern"
    ] ?? {}) as {
      enabled?: boolean;
      minOccurrences?: number;
      matching?: "exact" | "tight" | "loose";
    };
    if (repeatedPatternConfig.enabled !== false) {
      onProgress?.("Detecting repeated patterns...");
      // Detect with a low bar, then merge near-duplicates and apply the real
      // thresholds (an explicit minOccurrences is the repo's own bar).
      const rawPatterns = await this.detectRepeatedPatterns({ ...repeatedPatternConfig, minOccurrences: 2 });
      const patternDrifts = consolidateRepeatedPatterns(
        rawPatterns,
        repeatedPatternConfig.minOccurrences !== undefined
          ? { occurrences: repeatedPatternConfig.minOccurrences, files: 1, classes: 1, stylingClasses: 0 }
          : undefined,
      );
      drifts.push(...patternDrifts);
      if (patternDrifts.length > 0) {
        onProgress?.(`Found ${patternDrifts.length} repeated pattern issues`);
      }
    }

    // Step 2.7: Phase 4.1 - Cross-Variant Consistency Checking
    const variantCheckEnabled =
      checkVariants ??
      this.config.drift?.types?.["value-divergence"]?.checkVariants;
    if (variantCheckEnabled) {
      onProgress?.("Checking variant consistency...");
      const variantDrifts = checkVariantConsistency(components);
      if (variantDrifts.length > 0) {
        drifts.push(
          ...applySeverityOverrides(variantDrifts, this.config.drift.severity),
        );
        onProgress?.(`Found ${variantDrifts.length} variant inconsistencies`);
      }
    }

    // Step 2.8: Phase 4.2 - Token Utility Function Detection
    const tokenUtilityCheckEnabled =
      checkTokenUtilities ??
      this.config.drift?.types?.["hardcoded-value"]?.checkUtilities;
    if (tokenUtilityCheckEnabled) {
      onProgress?.("Detecting token utility functions...");
      const utilityAnalysis = detectTokenUtilities(components);
      if (utilityAnalysis.availableUtilities.length > 0) {
        onProgress?.(
          `Found ${utilityAnalysis.availableUtilities.length} token utilities: ${utilityAnalysis.availableUtilities.map((u) => u.name).join(", ")}`,
        );
        const utilityDrifts = checkTokenUtilityUsage(
          components,
          utilityAnalysis,
        );
        if (utilityDrifts.length > 0) {
          drifts.push(
            ...applySeverityOverrides(
              utilityDrifts,
              this.config.drift.severity,
            ),
          );
          onProgress?.(
            `Found ${utilityDrifts.length} hardcoded values that could use utilities`,
          );
        }
      }
    }

    // Step 2.9: Phase 4.3 - Example Code vs Production Code Analysis
    const exampleCheckEnabled =
      checkExamples ??
      this.config.drift?.types?.["missing-documentation"]?.checkExamples;
    if (exampleCheckEnabled) {
      onProgress?.("Analyzing example code compliance...");
      const exampleDrifts = checkExampleCompliance(components);
      if (exampleDrifts.length > 0) {
        drifts.push(
          ...applySeverityOverrides(exampleDrifts, this.config.drift.severity),
        );
        onProgress?.(
          `Found ${exampleDrifts.length} example/documentation issues`,
        );
      }
    }

    // Step 3: Apply severity filter (before other filters for efficiency)
    if (minSeverity) {
      drifts = filterBySeverity(drifts, minSeverity);
    }

    // Step 3.5: Drop opt-in types unless the repo enabled them
    drifts = drifts.filter((d) => isDriftTypeEnabled(this.config, d.type));

    // Step 4: Apply type filter
    if (filterType) {
      drifts = filterByType(drifts, filterType);
    }

    // Step 5: Apply promote rules from config
    if (this.config.drift.promote && this.config.drift.promote.length > 0) {
      drifts = applyPromoteRules(drifts, this.config.drift.promote, (msg) => {
        onProgress?.(`Warning: ${msg}`);
      });
    }

    // Step 6: Apply enforce rules from config
    if (this.config.drift.enforce && this.config.drift.enforce.length > 0) {
      drifts = applyEnforceRules(drifts, this.config.drift.enforce, (msg) => {
        onProgress?.(`Warning: ${msg}`);
      });
    }

    // Step 7: Apply ignore rules from config
    drifts = applyIgnoreRules(drifts, this.config.drift.ignore, (msg) => {
      onProgress?.(`Warning: ${msg}`);
    });

    // Step 8: Apply ignore list filtering
    let ignoredCount = 0;
    if (!includeIgnored) {
      const { loadIgnoreList, filterIgnored } =
        await import("../commands/ignore.js");
      const ignoreList = await loadIgnoreList(this.projectRoot);
      const filtered = filterIgnored(drifts, ignoreList);
      drifts = filtered.newDrifts;
      ignoredCount = filtered.ignoredCount;

      if (ignoredCount > 0) {
        onProgress?.(`Filtered out ${ignoredCount} ignored drift signals.`);
      }
    }

    // Step 9: Library components copied in (shadcn/ui) hold the library's
    // design, not the team's drift: list them as noted, don't count them.
    const vendored = setAsideVendored(drifts, await shadcnUiDirs(this.projectRoot));
    drifts = vendored.drifts;

    return {
      drifts,
      components,
      tokenCount: designValueTokens(scannedTokens).length,
      tokens: scannedTokens,
      unloadedTokenFiles: unloadedTokenFiles ?? [],
      ignoredCount,
      noted: [...judge.noted, ...vendored.noted],
      summary: calculateDriftSummary(drifts),
    };
  }

  private getUsageCollectorGlobs(): { include?: string[]; exclude?: string[] } {
    const include = new Set<string>();
    const exclude = new Set<string>();

    const addMany = (target: Set<string>, values?: string[]) => {
      if (!values) return;
      for (const value of values) {
        if (value?.trim()) target.add(value);
      }
    };

    const {
      react,
      nextjs,
      vue,
      svelte,
      angular,
      webcomponent,
      templates,
      tailwind,
      tokens,
    } = this.config.sources;

    for (const source of [
      react,
      nextjs,
      vue,
      svelte,
      angular,
      webcomponent,
      templates,
    ]) {
      if (!source?.enabled) continue;
      addMany(include, (source as { include?: string[] }).include);
      addMany(exclude, (source as { exclude?: string[] }).exclude);
    }

    if (tailwind?.enabled) {
      addMany(include, tailwind.files);
      addMany(exclude, tailwind.exclude);
    }

    if (tokens?.enabled) {
      addMany(include, tokens.files);
    }

    return {
      include: include.size > 0 ? [...include] : undefined,
      exclude: exclude.size > 0 ? [...exclude] : undefined,
    };
  }

  private async applyTailwindConfigAliasUsages(
    tokenUsageMap: Map<string, number>,
  ): Promise<void> {
    if (!this.config.sources.tailwind?.enabled) return;

    const aliasMap = await this.resolveTailwindSemanticAliasMap();
    if (aliasMap.size === 0) return;

    const usageGlobs = this.getUsageCollectorGlobs();
    const include = usageGlobs.include ?? [
      "**/*.{ts,tsx,js,jsx,vue,svelte,astro,html,mdx,md}",
    ];
    const exclude = usageGlobs.exclude ?? [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/.next/**",
    ];

    const files = (await glob(include, {
      cwd: this.projectRoot,
      ignore: exclude,
      absolute: false,
      nodir: true,
    })).sort();

    for (const file of files) {
      let content = "";
      try {
        content = await readFile(resolve(this.projectRoot, file), "utf-8");
      } catch {
        continue;
      }

      for (const classToken of this.extractTailwindClassTokens(content)) {
        const semantic = extractTailwindSemanticTokenNameLocal(classToken);
        if (!semantic) continue;

        const mapped = aliasMap.get(semantic);
        if (!mapped || mapped.size === 0) continue;

        for (const tokenName of mapped) {
          tokenUsageMap.set(tokenName, (tokenUsageMap.get(tokenName) || 0) + 1);
        }
      }
    }
  }

  private async resolveTailwindSemanticAliasMap(): Promise<
    Map<string, Set<string>>
  > {
    const configFile = this.findTailwindConfigFile();
    if (!configFile) return new Map();

    const visited = new Set<string>();
    const queue = [configFile];
    const aliases = new Map<string, Set<string>>();

    while (queue.length > 0 && visited.size < 64) {
      const filePath = queue.shift()!;
      if (visited.has(filePath)) continue;
      visited.add(filePath);

      let content = "";
      try {
        content = await readFile(filePath, "utf-8");
      } catch {
        continue;
      }

      this.extractTailwindColorAliasesFromSource(content, aliases);

      for (const specifier of this.extractLocalImportSpecifiers(content)) {
        const resolved = this.resolveLocalImport(filePath, specifier);
        if (resolved && !visited.has(resolved)) {
          queue.push(resolved);
        }
      }
    }

    return aliases;
  }

  private findTailwindConfigFile(): string | null {
    for (const name of [
      "tailwind.config.ts",
      "tailwind.config.js",
      "tailwind.config.mjs",
      "tailwind.config.cjs",
    ]) {
      const path = resolve(this.projectRoot, name);
      if (existsSync(path)) return path;
    }
    return null;
  }

  private extractLocalImportSpecifiers(content: string): string[] {
    const out = new Set<string>();
    const patterns = [
      /import[\s\S]*?\sfrom\s*["']([^"']+)["']/g,
      /(?:export\s+\{[^}]*\}\s+from|export\s+\*\s+from)\s*["']([^"']+)["']/g,
      /require\(\s*["']([^"']+)["']\s*\)/g,
    ];

    for (const pattern of patterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(content)) !== null) {
        const spec = match[1];
        if (spec?.startsWith(".")) out.add(spec);
      }
    }

    return [...out];
  }

  private resolveLocalImport(
    fromFile: string,
    specifier: string,
  ): string | null {
    const base = resolve(dirname(fromFile), specifier);
    const candidates = extname(base)
      ? [base]
      : [
          base,
          `${base}.ts`,
          `${base}.tsx`,
          `${base}.js`,
          `${base}.mjs`,
          `${base}.cjs`,
          resolve(base, "index.ts"),
          resolve(base, "index.tsx"),
          resolve(base, "index.js"),
          resolve(base, "index.mjs"),
          resolve(base, "index.cjs"),
        ];

    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }

  private extractTailwindColorAliasesFromSource(
    content: string,
    aliases: Map<string, Set<string>>,
  ): void {
    for (const colorsBlock of extractNamedObjectBlocks(content, "colors")) {
      const parsed = parseColorObjectAliases(colorsBlock);
      for (const [semantic, tokenNames] of parsed) {
        let bucket = aliases.get(semantic);
        if (!bucket) {
          bucket = new Set<string>();
          aliases.set(semantic, bucket);
        }
        for (const tokenName of tokenNames) bucket.add(tokenName);
      }
    }
  }

  private extractTailwindClassTokens(content: string): string[] {
    const classTokens = new Set<string>();

    // Generic string literal scan catches JSX, Astro, template literals, and utility wrappers.
    for (const literal of findStringLiterals(content)) {
      const raw = literal.value;
      if (!raw || (!raw.includes("-") && !raw.includes(":"))) continue;
      for (const token of raw.split(/\s+/)) {
        if (token) classTokens.add(token);
      }
    }

    // Also include extractor output for nested utility helper patterns.
    for (const extracted of extractStaticClassStrings(content)) {
      for (const token of extracted.classes) classTokens.add(token);
    }

    return [...classTokens];
  }

  /**
   * Scan barrel files (index.ts) for re-exports and count re-exported components as used.
   * Components re-exported from barrel files are part of the public API.
   */
  private async scanBarrelReExports(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const barrelFiles = (await glob("**/index.{ts,tsx,js,jsx}", {
      cwd,
      ignore: [
        "**/node_modules/**",
        "**/dist/**",
        "**/build/**",
        "**/.next/**",
      ],
      nodir: true,
      maxDepth: 6,
    })).sort();

    for (const barrelFile of barrelFiles.slice(0, 200)) {
      try {
        const content = await readFile(resolve(cwd, barrelFile), "utf-8");

        // Check for named re-exports: export { Button, Card } from './components'
        const namedPattern = /export\s*\{\s*([^}]+)\s*\}\s*from/g;
        let match: RegExpExecArray | null;
        while ((match = namedPattern.exec(content)) !== null) {
          const names = match[1]!
            .split(",")
            .map((n) => {
              // Handle "default as Name" and "Name as Alias"
              const parts = n.trim().split(/\s+as\s+/);
              return (parts[1] || parts[0] || "").trim();
            })
            .filter((n) => n && /^[A-Z]/.test(n)); // Only PascalCase (component names)

          for (const name of names) {
            componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
          }
        }

        // Check for default re-exports: export { default as Button } from './Button'
        const defaultReExportPattern =
          /export\s*\{\s*default\s+as\s+([A-Z][a-zA-Z0-9]*)\s*\}\s*from/g;
        while ((match = defaultReExportPattern.exec(content)) !== null) {
          const name = match[1]!;
          componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
        }

        // Check for wildcard re-exports: export * from './Button'
        // If the module name looks like a component name, count it
        const wildcardPattern = /export\s*\*\s*from\s*['"]\.\/([^'"]+)['"]/g;
        while ((match = wildcardPattern.exec(content)) !== null) {
          const moduleName = match[1]!;
          const segments = moduleName.split("/");
          const last = segments[segments.length - 1] || "";
          if (/^[A-Z]/.test(last)) {
            componentUsageMap.set(last, (componentUsageMap.get(last) || 0) + 1);
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Scan source files for dynamic imports and count imported components as used.
   * Handles React.lazy(() => import('./Component')) and next/dynamic patterns.
   */
  private async scanDynamicImports(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const sourceFiles = (await glob("**/*.{tsx,jsx,ts,js}", {
      cwd,
      ignore: [
        "**/node_modules/**",
        "**/dist/**",
        "**/build/**",
        "**/.next/**",
        "**/*.test.*",
        "**/*.spec.*",
      ],
      nodir: true,
      maxDepth: 6,
    })).sort();

    for (const file of sourceFiles.slice(0, 200)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");
        if (!content.includes("import(")) continue; // Quick check before regex

        const dynamicPattern = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
        let match: RegExpExecArray | null;
        while ((match = dynamicPattern.exec(content)) !== null) {
          const modulePath = match[1]!;
          const segments = modulePath.split("/");
          const last = (segments[segments.length - 1] || "").replace(
            /\.(tsx?|jsx?)$/,
            "",
          );
          if (/^[A-Z]/.test(last)) {
            componentUsageMap.set(last, (componentUsageMap.get(last) || 0) + 1);
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Scan Vue, Svelte, and Angular template blocks for component usage.
   * Vue SFCs reference components in <template> blocks as <MyComponent />,
   * Angular templates use <app-my-component> selectors,
   * which aren't detected by JS import scanning.
   */
  private async scanTemplateComponentUsage(
    componentUsageMap: Map<string, number>,
    knownComponents: string[],
  ): Promise<void> {
    if (knownComponents.length === 0) return;
    const cwd = this.projectRoot;
    const templateFiles = (await glob("**/*.{vue,svelte,html}", {
      cwd,
      ignore: [
        "**/node_modules/**",
        "**/dist/**",
        "**/build/**",
        "**/.next/**",
      ],
      nodir: true,
      maxDepth: 8,
    })).sort();

    const knownSet = new Set(knownComponents);
    // Build a kebab-case lookup for Vue/Angular (MyComponent -> my-component)
    const kebabMap = new Map<string, string>();
    for (const name of knownComponents) {
      const kebab = name.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
      kebabMap.set(kebab, name);
      // Angular selectors often use app- prefix: ButtonComponent -> app-button
      const angularSelector = `app-${kebab.replace(/-component$/, "")}`;
      kebabMap.set(angularSelector, name);
    }

    for (const file of templateFiles.slice(0, 300)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");

        // Match PascalCase component tags: <MyComponent or <MyComponent>
        const pascalPattern = /<([A-Z][a-zA-Z0-9]*)\s*/g;
        let match: RegExpExecArray | null;
        while ((match = pascalPattern.exec(content)) !== null) {
          const name = match[1]!;
          if (knownSet.has(name)) {
            componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
          }
        }

        // Match kebab-case component tags in Vue: <my-component or <my-component>
        const kebabPattern = /<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)[\s>/]/g;
        while ((match = kebabPattern.exec(content)) !== null) {
          const kebab = match[1]!;
          const pascal = kebabMap.get(kebab);
          if (pascal) {
            componentUsageMap.set(
              pascal,
              (componentUsageMap.get(pascal) || 0) + 1,
            );
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Scan for Vue auto-registration patterns.
   * Detects app.component('Name', ...) and Vue.component('Name', ...) calls.
   */
  private async scanAutoRegistration(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const sourceFiles = (await glob("**/*.{ts,js,tsx,jsx}", {
      cwd,
      ignore: [
        "**/node_modules/**",
        "**/dist/**",
        "**/build/**",
        "**/.next/**",
      ],
      nodir: true,
      maxDepth: 4,
    })).sort();

    for (const file of sourceFiles.slice(0, 100)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");
        if (!content.includes(".component(")) continue;

        // Match: app.component('Name', ...) or Vue.component('Name', ...)
        const pattern = /\.component\(\s*['"]([A-Z][a-zA-Z0-9]*)['"]/g;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(content)) !== null) {
          const name = match[1]!;
          componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Scan Angular NgModule files for declared components.
   * Components in declarations: [...] are registered and should count as used.
   */
  private async scanNgModuleDeclarations(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const moduleFiles = (await glob("**/*.module.ts", {
      cwd,
      ignore: ["**/node_modules/**", "**/dist/**", "**/build/**"],
      nodir: true,
      maxDepth: 8,
    })).sort();

    for (const file of moduleFiles.slice(0, 50)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");
        if (!content.includes("declarations")) continue;

        // Match declarations: [Component1, Component2, ...]
        const declMatch = content.match(/declarations\s*:\s*\[([\s\S]*?)\]/);
        if (declMatch) {
          const names = declMatch[1]!.match(
            /\b([A-Z][a-zA-Z]+(?:Component|Directive|Pipe))\b/g,
          );
          if (names) {
            for (const name of names) {
              componentUsageMap.set(
                name,
                (componentUsageMap.get(name) || 0) + 1,
              );
            }
          }
        }

        // Also match imports: [...] and exports: [...] arrays
        for (const key of ["imports", "exports"]) {
          const match = content.match(
            new RegExp(`${key}\\s*:\\s*\\[([\\s\\S]*?)\\]`),
          );
          if (match) {
            const names = match[1]!.match(
              /\b([A-Z][a-zA-Z]+(?:Component|Module))\b/g,
            );
            if (names) {
              for (const name of names) {
                componentUsageMap.set(
                  name,
                  (componentUsageMap.get(name) || 0) + 1,
                );
              }
            }
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Scan Storybook story files for component imports.
   * A component referenced in a .stories file is documented/tested and should count as used.
   */
  private async scanStoryFileUsages(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const storyFiles = (await glob("**/*.stories.{ts,tsx,js,jsx}", {
      cwd,
      ignore: ["**/node_modules/**", "**/dist/**", "**/build/**"],
      nodir: true,
      maxDepth: 8,
    })).sort();

    for (const file of storyFiles.slice(0, 200)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");

        // Match named imports: import { Button, Card } from '...'
        const importPattern = /import\s*\{\s*([^}]+)\s*\}\s*from/g;
        let match: RegExpExecArray | null;
        while ((match = importPattern.exec(content)) !== null) {
          const names = match[1]!
            .split(",")
            .map((n) => {
              const parts = n.trim().split(/\s+as\s+/);
              return (parts[0] || "").trim();
            })
            .filter((n) => n && /^[A-Z]/.test(n));

          for (const name of names) {
            componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
          }
        }

        // Match default imports: import Button from '...'
        const defaultImportPattern = /import\s+([A-Z][a-zA-Z0-9]*)\s+from/g;
        while ((match = defaultImportPattern.exec(content)) !== null) {
          const name = match[1]!;
          componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
        }

        // Match CSF3 component meta: component: Button or component: () => Button
        const metaPattern = /component\s*:\s*([A-Z][a-zA-Z0-9]*)/g;
        while ((match = metaPattern.exec(content)) !== null) {
          const name = match[1]!;
          componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Scan for Lit and Web Component registration patterns.
   * customElements.define('my-button', MyButton) and @customElement('my-button')
   * mean the component is registered and used by the browser.
   */
  private async scanWebComponentRegistrations(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const files = (await glob("**/*.{ts,js}", {
      cwd,
      ignore: [
        "**/node_modules/**",
        "**/dist/**",
        "**/build/**",
        "**/*.d.ts",
        "**/*.spec.*",
        "**/*.test.*",
      ],
      nodir: true,
      maxDepth: 8,
    })).sort();

    for (const file of files.slice(0, 500)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");

        // Match customElements.define('tag-name', ClassName)
        const definePattern =
          /customElements\.define\s*\(\s*['"][^'"]+['"]\s*,\s*([A-Z][a-zA-Z0-9]*)/g;
        let match: RegExpExecArray | null;
        while ((match = definePattern.exec(content)) !== null) {
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
        }

        // Match @customElement('tag-name') decorator
        const decoratorPattern = /@customElement\s*\(\s*['"][^'"]+['"]\s*\)/g;
        if (decoratorPattern.test(content)) {
          // The class following this decorator is registered
          const classPattern = /class\s+([A-Z][a-zA-Z0-9]*)\s+extends/g;
          while ((match = classPattern.exec(content)) !== null) {
            componentUsageMap.set(
              match[1]!,
              (componentUsageMap.get(match[1]!) || 0) + 1,
            );
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * In Nuxt 3, components in the components/ directory are auto-imported globally.
   * If we detect Nuxt (nuxt.config.ts exists), mark all components in components/ as used.
   */
  private async scanNuxtAutoImports(
    componentUsageMap: Map<string, number>,
    componentNames: Set<string>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    // Check for Nuxt config
    const nuxtConfigs = (await glob("nuxt.config.{ts,js,mjs}", {
      cwd,
      nodir: true,
    })).sort();
    if (nuxtConfigs.length === 0) return;

    // In Nuxt, all components in components/ are auto-imported
    for (const name of componentNames) {
      // Mark as used (they're available globally via auto-import)
      componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
    }
  }

  /**
   * Scan test files for component imports.
   * Components imported in .test.tsx/.spec.tsx are actively maintained/tested.
   */
  private async scanTestFileUsages(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const testFiles = (await glob("**/*.{test,spec}.{ts,tsx,js,jsx}", {
      cwd,
      ignore: ["**/node_modules/**", "**/dist/**", "**/build/**"],
      nodir: true,
      maxDepth: 8,
    })).sort();

    for (const file of testFiles.slice(0, 300)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");

        // Match named imports: import { Button, Card } from '...'
        const importPattern = /import\s*\{\s*([^}]+)\s*\}\s*from/g;
        let match: RegExpExecArray | null;
        while ((match = importPattern.exec(content)) !== null) {
          const names = match[1]!
            .split(",")
            .map((n) => {
              const parts = n.trim().split(/\s+as\s+/);
              return (parts[0] || "").trim();
            })
            .filter((n) => n && /^[A-Z]/.test(n));

          for (const name of names) {
            componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
          }
        }

        // Match default imports: import Button from '...'
        const defaultImportPattern = /import\s+([A-Z][a-zA-Z0-9]*)\s+from/g;
        while ((match = defaultImportPattern.exec(content)) !== null) {
          const name = match[1]!;
          componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Scan for HOC and wrapper patterns that count as component usage.
   * Detects forwardRef(Component), memo(Component), styled(Component),
   * withXxx(Component), Object.assign(Component, { ... }), and
   * compound component patterns like Component.Sub = SubComponent.
   */
  private async scanHOCWrapperUsages(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    const sourceFiles = (await glob("**/*.{ts,tsx,js,jsx}", {
      cwd,
      ignore: [
        "**/node_modules/**",
        "**/dist/**",
        "**/build/**",
        "**/.next/**",
        "**/*.d.ts",
      ],
      nodir: true,
      maxDepth: 8,
    })).sort();

    for (const file of sourceFiles.slice(0, 500)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");

        // forwardRef(Component) / React.forwardRef(Component)
        const forwardRefPattern =
          /(?:React\.)?forwardRef\s*[(<]\s*(?:function\s+)?([A-Z][a-zA-Z0-9]*)/g;
        let match: RegExpExecArray | null;
        while ((match = forwardRefPattern.exec(content)) !== null) {
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
        }

        // Also: const X = forwardRef(...) — the wrapped result is the component
        const forwardRefAssignPattern =
          /const\s+([A-Z][a-zA-Z0-9]*)\s*=\s*(?:React\.)?forwardRef/g;
        while ((match = forwardRefAssignPattern.exec(content)) !== null) {
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
        }

        // memo(Component) / React.memo(Component)
        const memoPattern = /(?:React\.)?memo\(\s*([A-Z][a-zA-Z0-9]*)\s*[,)]/g;
        while ((match = memoPattern.exec(content)) !== null) {
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
        }

        // styled(Component) / styled.div / emotion patterns
        const styledPattern = /styled\(\s*([A-Z][a-zA-Z0-9]*)\s*\)/g;
        while ((match = styledPattern.exec(content)) !== null) {
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
        }

        // withXxx(Component) — HOC patterns
        const hocPattern = /with[A-Z][a-zA-Z]*\(\s*([A-Z][a-zA-Z0-9]*)\s*[,)]/g;
        while ((match = hocPattern.exec(content)) !== null) {
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
        }

        // Object.assign(Component, { Sub1, Sub2 }) — compound component pattern
        const assignPattern =
          /Object\.assign\(\s*([A-Z][a-zA-Z0-9]*)\s*,\s*\{([^}]+)\}/g;
        while ((match = assignPattern.exec(content)) !== null) {
          // The base component is used
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
          // Each assigned sub-component is used
          const subs = match[2]!.match(/\b([A-Z][a-zA-Z0-9]*)\b/g);
          if (subs) {
            for (const sub of subs) {
              componentUsageMap.set(sub, (componentUsageMap.get(sub) || 0) + 1);
            }
          }
        }

        // Component.Sub = SubComponent — compound component property assignment
        const compoundPattern =
          /([A-Z][a-zA-Z0-9]*)\.([A-Z][a-zA-Z0-9]*)\s*=\s*([A-Z][a-zA-Z0-9]*)/g;
        while ((match = compoundPattern.exec(content)) !== null) {
          // Both the parent and the assigned component are used
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
          componentUsageMap.set(
            match[3]!,
            (componentUsageMap.get(match[3]!) || 0) + 1,
          );
        }

        // React.createElement(Component, ...) — non-JSX rendering
        const createElementPattern =
          /React\.createElement\(\s*([A-Z][a-zA-Z0-9]*)/g;
        while ((match = createElementPattern.exec(content)) !== null) {
          componentUsageMap.set(
            match[1]!,
            (componentUsageMap.get(match[1]!) || 0) + 1,
          );
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Detect component libraries and mark all exported components as used.
   * If package.json has a "main" or "exports" field pointing to a barrel file,
   * all components re-exported from that barrel are the product's public API.
   */
  private async scanPackageExports(
    componentUsageMap: Map<string, number>,
  ): Promise<void> {
    const cwd = this.projectRoot;
    try {
      const pkgContent = await readFile(resolve(cwd, "package.json"), "utf-8");
      const pkg = JSON.parse(pkgContent);

      // Detect if this is a component library by checking for:
      // - exports field with ./ entries
      // - main/module pointing to index file
      // - "react" or "vue" in peerDependencies (library pattern)
      const hasPeerReact =
        pkg.peerDependencies?.react || pkg.peerDependencies?.vue;
      const hasExports = pkg.exports && typeof pkg.exports === "object";
      const mainEntry = pkg.main || pkg.module || "";
      const isLibraryPattern = hasPeerReact && (hasExports || mainEntry);

      if (!isLibraryPattern) return;

      // Scan the root barrel file(s) for exports — these are the public API
      const rootBarrels = (await glob("src/index.{ts,tsx,js,jsx}", {
        cwd,
        nodir: true,
      })).sort();

      for (const barrel of rootBarrels) {
        try {
          const content = await readFile(resolve(cwd, barrel), "utf-8");

          // Named exports: export { Button, Card } from '...'
          const namedPattern = /export\s*\{\s*([^}]+)\s*\}\s*from/g;
          let match: RegExpExecArray | null;
          while ((match = namedPattern.exec(content)) !== null) {
            const names = match[1]!
              .split(",")
              .map((n) => {
                const parts = n.trim().split(/\s+as\s+/);
                return (parts[1] || parts[0] || "").trim();
              })
              .filter((n) => n && /^[A-Z]/.test(n));

            for (const name of names) {
              componentUsageMap.set(
                name,
                (componentUsageMap.get(name) || 0) + 1,
              );
            }
          }

          // Default re-exports: export { default as Button } from '...'
          const defaultPattern =
            /export\s*\{\s*default\s+as\s+([A-Z][a-zA-Z0-9]*)\s*\}\s*from/g;
          while ((match = defaultPattern.exec(content)) !== null) {
            componentUsageMap.set(
              match[1]!,
              (componentUsageMap.get(match[1]!) || 0) + 1,
            );
          }

          // Wildcard re-exports: export * from './Button'
          const wildcardPattern = /export\s*\*\s*from\s*['"]\.\/([^'"]+)['"]/g;
          while ((match = wildcardPattern.exec(content)) !== null) {
            const moduleName = match[1]!;
            const segments = moduleName.split("/");
            const last = segments[segments.length - 1] || "";
            if (/^[A-Z]/.test(last)) {
              componentUsageMap.set(
                last,
                (componentUsageMap.get(last) || 0) + 1,
              );
            }
          }

          // Direct exports: export const Button = ... or export function Button
          const directExportPattern =
            /export\s+(?:const|function|class)\s+([A-Z][a-zA-Z0-9]*)/g;
          while ((match = directExportPattern.exec(content)) !== null) {
            componentUsageMap.set(
              match[1]!,
              (componentUsageMap.get(match[1]!) || 0) + 1,
            );
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // No package.json or not parseable — not a library
    }
  }

  /**
   * Scan for components passed as values — JSX prop values, object property values,
   * and array elements. Catches patterns like:
   *   transition={DialogTransition}
   *   { toolbarAccount: AccountPopover }
   *   [DialogTransition, BackdropTransition]
   */
  private async scanComponentAsValueUsages(
    componentUsageMap: Map<string, number>,
    knownComponents: string[],
  ): Promise<void> {
    if (knownComponents.length === 0) return;
    const cwd = this.projectRoot;
    const sourceFiles = (await glob("**/*.{tsx,jsx,ts,js}", {
      cwd,
      ignore: [
        "**/node_modules/**",
        "**/dist/**",
        "**/build/**",
        "**/.next/**",
        "**/*.d.ts",
      ],
      nodir: true,
      maxDepth: 8,
    })).sort();

    // Build a Set for O(1) lookup
    const knownSet = new Set(knownComponents);

    for (const file of sourceFiles.slice(0, 500)) {
      try {
        const content = await readFile(resolve(cwd, file), "utf-8");

        // Match component names used as values in these contexts:
        // 1. JSX prop value:  ={ComponentName}  or ={ComponentName}
        // 2. Object property: : ComponentName, or : ComponentName}
        // 3. Ternary with component: ? ComponentName : or : ComponentName}
        // 4. Array element: [ComponentName, or , ComponentName]
        //
        // We look for PascalCase identifiers preceded by value-assignment contexts
        const valuePattern = /(?:[=:?]\s*|,\s*|\[\s*)([A-Z][a-zA-Z0-9]*)\b/g;
        let match: RegExpExecArray | null;
        while ((match = valuePattern.exec(content)) !== null) {
          const name = match[1]!;
          if (knownSet.has(name)) {
            componentUsageMap.set(name, (componentUsageMap.get(name) || 0) + 1);
          }
        }
      } catch {
        // ignore unreadable files
      }
    }
  }

  /**
   * Detect repeated class patterns across source files
   */
  private async detectRepeatedPatterns(config: {
    minOccurrences?: number;
    matching?: "exact" | "tight" | "loose";
  }): Promise<DriftSignal[]> {
    const occurrences: ClassOccurrence[] = [];
    const cwd = this.projectRoot;

    // Find all source files
    const patterns = ["**/*.tsx", "**/*.jsx", "**/*.vue", "**/*.svelte"];
    const ignore = [
      "**/node_modules/**",
      "**/dist/**",
      "**/.next/**",
      "**/build/**",
    ];

    const files = (await glob(patterns, { cwd, ignore, absolute: true })).sort();

    for (const file of files) {
      try {
        const content = await readFile(file, "utf-8");
        const relativePath = file.replace(cwd + "/", "");
        // Tests, stories, email templates and artwork are not the product UI.
        if (classifyFileContext(relativePath, content)) continue;

        // Extract static class strings using existing extractor
        const classStrings = extractStaticClassStrings(content);

        for (const cs of classStrings) {
          // Only classes that are always applied: merging conditional
          // branches invents markup that never renders.
          const allClasses = (cs.baseClasses ?? cs.classes).join(" ");
          if (allClasses.trim()) {
            occurrences.push({
              classes: allClasses,
              file: relativePath,
              line: cs.line,
            });
          }
        }
      } catch {
        // Skip files that can't be read
      }
    }

    return detectRepeatedPatterns(occurrences, {
      minOccurrences: config.minOccurrences ?? 2,
      matching: config.matching ?? "exact",
    });
  }
}
