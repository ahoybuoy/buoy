/**
 * The drift-derived half of HealthMetrics, shared by `show health`,
 * `show all` and `drift check`.
 *
 * Every count here is a count of values, not of drift signals. Stylesheet,
 * component and Tailwind findings group a file's values into one signal, so
 * counting signals scored a site with ~190 hardcoded values in five CSS files
 * as "Great, just 5 hardcoded values left to tokenize".
 */
import type { DriftSignal, HealthMetrics } from "@buoy-design/core";
import { countFindings, countHardcodedValues, valuesInDrift } from "@buoy-design/core";

// Known vendored shadcn/ui component filenames
const VENDORED_SHADCN_FILES = new Set([
  'dropdown-menu', 'sidebar', 'menubar', 'select', 'sheet',
  'dialog', 'popover', 'tooltip', 'accordion', 'alert-dialog',
  'command', 'context-menu', 'navigation-menu', 'hover-card',
  'radio-group', 'toggle-group', 'tabs', 'scroll-area',
  'separator', 'slider', 'switch', 'textarea', 'toast',
  'toaster', 'sonner', 'carousel', 'chart', 'drawer',
  'input-otp', 'resizable', 'pagination', 'breadcrumb',
  'collapsible', 'aspect-ratio', 'avatar', 'badge',
  'calendar', 'card', 'checkbox', 'form', 'input', 'label',
  'progress', 'skeleton', 'table', 'toggle', 'button',
]);

function isVendoredShadcnFile(filePath: string): boolean {
  // Extract basename without extension
  const basename = (filePath.split('/').pop() || '').replace(/\.(tsx|jsx|ts|js)$/, '');
  if (!VENDORED_SHADCN_FILES.has(basename)) return false;

  // Match on any UI-related directory path (not just components/ui/)
  // Catches: src/ui/, src/primitives/, src/ds/components/, src/libs/ui/,
  // registry/new-york/ui/, packages/ui/src/components/, etc.
  return /\/(ui|primitives|registry|ds)\b/.test(filePath)
    || /\/components\//.test(filePath);
}

/** Files a team edits by hand to style UI: components and their stylesheets. */
function isUiSourceFile(filePath: string): boolean {
  return /\.(tsx|jsx|vue|svelte|css|scss|sass|less)$/.test(filePath);
}

function isLikelyGeneratedFile(filePath: string, issueCount: number): boolean {
  const filename = filePath.split('/').pop() || '';
  if (issueCount > 50 && (filename.startsWith('icon') || filename.includes('icons'))) return true;
  return false;
}

export function colorValuesIn(text: string): string[] {
  const matches = text.match(/#[0-9a-f]{3,8}\b|(?:rgba?|hsla?)\([^)]*\)/gi) ?? [];
  return matches.map((m) => m.startsWith("#") ? m : m.replace(/\s*,\s*/g, ", ").replace(/\(\s+|\s+\)/g, (p) => p.trim()));
}

/**
 * The colours a hardcoded-value signal holds, one per occurrence. The message
 * names at most four ("#69c, #0077cc and 9 more"), so read the per-occurrence
 * list when the signal has one.
 */
function colorOccurrences(d: DriftSignal): string[] {
  const entries = d.details?.affectedFiles;
  if (entries?.length) {
    // "colour: #69c (line 11)" / "color: #fff (src/a.tsx:3)" / "bg-[#fff] (line 2)".
    // A shadow's rgba() is part of the shadow, not a colour choice of its own.
    return entries.flatMap((e) => {
      if (/^[a-z -]*shadow:/i.test(e)) return [];
      // shadow-[0_4px_12px_#0001] is a shadow; shadow-[#123456] is a colour.
      const tailwindShadow = /(?:^|:)(?:drop-)?shadow-\[([^\]]+)\]/.exec(e);
      if (tailwindShadow && !/^(#[0-9a-f]{3,8}|(?:rgba?|hsla?)\([^)]*\))$/i.test(tailwindShadow[1]!)) return [];
      return colorValuesIn(e.replace(/\((?:line \d+|[^()]*:\d+(?::\d+)?)\)\s*$/, "")).slice(0, 1);
    });
  }
  if (!d.message.includes("color")) return [];
  const colonIdx = d.message.lastIndexOf(":");
  return colonIdx === -1 ? [] : colorValuesIn(d.message.slice(colonIdx + 1));
}

/**
 * Extract rich suggestion context from drift signals for better health suggestions.
 * Counts are values (one per occurrence), the same unit as hardcodedValueCount.
 */
export function computeRichSuggestionContext(drifts: DriftSignal[]): {
  topHardcodedColor?: { value: string; count: number };
  vendoredDriftCount: number;
  worstFile?: { path: string; issueCount: number };
  uniqueSpacingValues?: number;
} {
  const colorCounts = new Map<string, number>();
  for (const d of drifts) {
    if (d.type !== "hardcoded-value") continue;
    for (const c of colorOccurrences(d)) {
      colorCounts.set(c, (colorCounts.get(c) || 0) + 1);
    }
  }
  const topColorEntry = [...colorCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  const topHardcodedColor = topColorEntry
    ? { value: topColorEntry[0], count: topColorEntry[1] }
    : undefined;

  // Find file with most findings, separating vendored shadcn files
  let vendoredDriftCount = 0;
  const userFileCounts = new Map<string, number>();
  for (const d of drifts) {
    const loc = d.source?.location;
    if (!loc) continue;
    const file = loc.split(":")[0];
    if (!file) continue;

    // Filter vendored files for ALL drift types (not just hardcoded-value)
    if (isVendoredShadcnFile(file)) {
      if (d.type === "hardcoded-value") vendoredDriftCount += valuesInDrift(d);
      continue;
    }

    if (isUiSourceFile(file)) {
      userFileCounts.set(file, (userFileCounts.get(file) || 0) + valuesInDrift(d));
    }
  }

  const worstFileEntry = [...userFileCounts.entries()]
    .filter(([file, count]) => !isLikelyGeneratedFile(file, count))
    .sort((a, b) => b[1] - a[1])[0];
  const worstFile = worstFileEntry
    ? { path: worstFileEntry[0], issueCount: worstFileEntry[1] }
    : undefined;

  // Count unique spacing values from hardcoded-value messages about size/spacing
  const spacingValues = new Set<string>();
  for (const d of drifts) {
    if (d.type !== "hardcoded-value") continue;
    if (!d.message.includes("size value")) continue;

    const colonIdx = d.message.lastIndexOf(":");
    if (colonIdx === -1) continue;
    const valuesStr = d.message.slice(colonIdx + 1).trim();
    const values = valuesStr.split(",").map(v => v.trim()).filter(v => v.length > 0);
    for (const v of values) {
      spacingValues.add(v);
    }
  }
  const uniqueSpacingValues = spacingValues.size > 0 ? spacingValues.size : undefined;

  return { topHardcodedColor, worstFile, uniqueSpacingValues, vendoredDriftCount };
}

/** Every HealthMetrics field that comes from the drift signals alone. */
export type DriftHealthCounts = Omit<
  HealthMetrics,
  "componentCount" | "tokenCount" | "hasUtilityFramework" | "hasDesignSystemLibrary" | "notedCount" | "detectedFrameworkNames"
>;

export function driftHealthCounts(drifts: DriftSignal[]): DriftHealthCounts {
  const count = (type: DriftSignal["type"]) => drifts.filter((d) => d.type === type).length;
  const richContext = computeRichSuggestionContext(drifts);

  // Files holding more than two hardcoded values
  const fileValueCounts = new Map<string, number>();
  for (const d of drifts) {
    if (d.type !== "hardcoded-value") continue;
    const file = d.source?.location?.split(":")[0];
    if (file) fileValueCounts.set(file, (fileValueCounts.get(file) || 0) + valuesInDrift(d));
  }

  return {
    hardcodedValueCount: countHardcodedValues(drifts),
    unusedTokenCount: count("unused-token"),
    namingInconsistencyCount: count("naming-inconsistency"),
    criticalCount: drifts.filter((d) => d.severity === "critical").length,
    accessibilityConflictCount: count("accessibility-conflict"),
    colorContrastCount: count("color-contrast"),
    // Values in vendored shadcn files are the library's: out of the total,
    // as they are out of the user's hardcoded count (hardcodedValueCount -
    // vendoredDriftCount in the score).
    totalDriftCount: Math.max(0, countFindings(drifts) - richContext.vendoredDriftCount),
    unusedComponentCount: count("unused-component"),
    repeatedPatternCount: count("repeated-pattern"),
    orphanedComponentCount: count("orphaned-component"),
    semanticMismatchCount: count("semantic-mismatch"),
    deprecatedPatternCount: count("deprecated-pattern"),
    orphanedTokenCount: count("orphaned-token"),
    valueDivergenceCount: count("value-divergence"),
    missingDocumentationCount: count("missing-documentation"),
    frameworkSprawlCount: count("framework-sprawl"),
    highDensityFileCount: [...fileValueCounts.values()].filter((n) => n > 2).length,
    vendoredDriftCount: richContext.vendoredDriftCount,
    topHardcodedColor: richContext.topHardcodedColor,
    worstFile: richContext.worstFile,
    uniqueSpacingValues: richContext.uniqueSpacingValues,
  };
}
