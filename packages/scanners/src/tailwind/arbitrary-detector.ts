import { exactTailwindClass, normalizeHexColor, type ThemeSizes } from './exact-class.js';
import { readFileSync } from 'fs';
import { glob } from 'glob';
import { relative } from 'path';
import type { DriftSignal, DriftSource } from '@buoy-design/core';
import { classifyFileContext, compareTokenPreference, isTailwindDesignValue, lineIntent, parseArbitraryClass, type DesignToken, type IntentEvidence } from '@buoy-design/core';

export interface ArbitraryValue {
  type: 'color' | 'spacing' | 'size' | 'timing' | 'grid' | 'css-property' | 'border' | 'layout' | 'transform' | 'filter' | 'typography' | 'visual' | 'other';
  value: string;
  fullClass: string;
  file: string;
  line: number;
  column: number;
}

/**
 * Decides whether a class the code marks as deliberate should be set aside.
 * `line` is 1-based; `lines` is the file's content. Defaults to the shared
 * comment and optical-nudge rules; the CLI adds commit history and records
 * what it set aside.
 */
export type ArbitraryValueJudge = (file: string, line: number, fullClass: string, lines: readonly string[]) => IntentEvidence | null;

export interface ArbitraryDetectorConfig {
  projectRoot: string;
  include?: string[];
  exclude?: string[];
  judge?: ArbitraryValueJudge;
  /** The project's theme colours (hex -> class suffix), for exact colour fixes. */
  themeColors?: Map<string, string>;
  /** The project's theme font sizes, spacing and radii, for exact size fixes. */
  themeSizes?: ThemeSizes;
  /** Default scales the project replaced, whose classes don't exist there. */
  replacedScales?: ReadonlySet<string>;
  /** Design-system tokens, used when no Tailwind theme key maps the value. */
  designTokens?: TailwindDesignToken[];
}

/** Token fields the arbitrary-value fixer reads. */
export type TailwindDesignToken = {
  name: string;
  category?: string;
  aliases?: string[];
  metadata?: { deprecated?: boolean; generatedCssVariable?: boolean; alternateValues?: unknown[] };
  value: { type: string; hex?: string; value?: unknown; unit?: string };
};

/** A value used in this many files is a de facto step: propose it, don't snap it. */
export const REPEATED_VALUE_FILES = 3;

const defaultJudge: ArbitraryValueJudge = (_file, line, fullClass, lines) =>
  lineIntent(lines, line - 1, { fullClass });

// Common modifiers that can prefix arbitrary value classes
// Handles: dark:, before:, after:, hover:, focus:, lg:, sm:, @md:, @min-[28rem]:, has-[>svg]:, etc.
// Also handles arbitrary variant selectors like [&>svg]:, [&_pre]:, [&>div]:
// The leading lookbehind stops a pattern starting mid-word: without it
// `border-[var(--x)]` also matched as `order-[...]` and `shadow-[...]` as `w-[...]`.
const MODIFIER_PREFIX = '(?<![\\w-])(?:(?:@(?:min|max)-\\[[^\\]]+\\]|@[a-z]+|[a-z-]+|has-\\[[^\\]]+\\]|\\[&[^\\]]+\\]):)*';

// Negative prefix for classes like -translate-x-[20px], -z-[1], -order-[1]
const NEGATIVE_PREFIX = '-?';

// Tailwind v4 uses parentheses syntax for CSS variables: w-(--button-width), p-(--spacing)
// This is distinct from the bracket syntax: w-[var(--button-width)]
const TAILWIND_V4_PATTERNS = {
  // Size utilities: w-(--var), h-(--var), min-w-(--var), max-w-(--var), etc.
  size: new RegExp(`${MODIFIER_PREFIX}(?:w|h|min-w|max-w|min-h|max-h|size)-\\(--[\\w-]+\\)`, 'g'),

  // Spacing utilities: p-(--var), m-(--var), gap-(--var), etc.
  spacing: new RegExp(`${MODIFIER_PREFIX}(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|inset|inset-x|inset-y|top|right|bottom|left|start|end)-\\(--[\\w-]+\\)`, 'g'),

  // Color utilities: text-(--var), bg-(--var), border-(--var), etc.
  color: new RegExp(`${MODIFIER_PREFIX}(?:text|bg|border|fill|stroke|from|via|to|accent|caret|decoration|shadow)-\\(--[\\w-]+\\)`, 'g'),

  // Other utilities with CSS variables
  other: new RegExp(`${MODIFIER_PREFIX}[\\w-]+-\\(--[\\w-]+\\)`, 'g'),
};

// Patterns for arbitrary values in Tailwind classes
const ARBITRARY_PATTERNS = {
  // Colors: text-[#fff], bg-[#ff6b6b], border-[rgb(...)], via-[#hex]/opacity, etc.
  // Note: This pattern should only match color VALUES, not width/sizing values
  // Also handles modifier prefixes like dark:bg-[#1a1a1a]
  color: new RegExp(`${MODIFIER_PREFIX}(?:text|bg|border|fill|stroke|from|via|to|accent|caret|decoration|shadow)-\\[([^\\]]+)\\](?:/\\d+)?`, 'g'),

  // Type hint color syntax: bg-[color:rgba(...)], text-[color:hsl(...)], etc.
  // This is Tailwind's explicit type hint syntax for disambiguation
  typeHintColor: new RegExp(`${MODIFIER_PREFIX}(?:text|bg|border|fill|stroke|from|via|to|accent|caret|decoration|shadow)-\\[color:([^\\]]+)\\]`, 'g'),

  // Spacing: p-[17px], m-[2rem], gap-[10px], scroll-m-[10px], scroll-p-[20px], etc.
  // Also handles modifier prefixes like before:p-[10px]
  spacing: new RegExp(`${MODIFIER_PREFIX}(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|inset|inset-x|inset-y|top|right|bottom|left|start|end|scroll-m|scroll-mx|scroll-my|scroll-mt|scroll-mr|scroll-mb|scroll-ml|scroll-p|scroll-px|scroll-py|scroll-pt|scroll-pr|scroll-pb|scroll-pl)-\\[([^\\]]+)\\]`, 'g'),

  // Sizing: w-[100px], h-[50vh], min-w-[300px], etc.
  // Also handles modifier prefixes like before:h-[300px], after:w-[240px]
  size: new RegExp(`${MODIFIER_PREFIX}(?:w|h|min-w|max-w|min-h|max-h|size)-\\[([^\\]]+)\\]`, 'g'),

  // Font size: text-[14px], text-[1.5rem]
  fontSize: new RegExp(`${MODIFIER_PREFIX}text-\\[(\\d+(?:\\.\\d+)?(?:px|rem|em))\\]`, 'g'),

  // Grid templates: grid-cols-[...], grid-rows-[...], cols-[...], rows-[...], auto-cols-[...], auto-rows-[...]
  // Note: cols-[...] and rows-[...] are Tailwind shorthands for grid-template-columns/rows
  grid: new RegExp(`${MODIFIER_PREFIX}(?:grid-cols|grid-rows|cols|rows|auto-cols|auto-rows)-\\[([^\\]]+)\\]`, 'g'),

  // Timing/animation: duration-[5s], delay-[200ms], transition-[...]
  timing: new RegExp(`${MODIFIER_PREFIX}(?:duration|delay|transition|ease)-\\[([^\\]]+)\\]`, 'g'),

  // Drop shadow and other shadow variants with arbitrary values
  dropShadow: new RegExp(`${MODIFIER_PREFIX}drop-shadow-\\[([^\\]]+)\\]`, 'g'),

  // Border radius: rounded-[2px], rounded-t-[4px], rounded-bl-[8px]
  borderRadius: new RegExp(`${MODIFIER_PREFIX}rounded(?:-(?:t|r|b|l|tl|tr|bl|br|s|e|ss|se|es|ee))?-\\[([^\\]]+)\\]`, 'g'),

  // Ring width: ring-[3px] (not ring color which would be ring-[#color])
  ringWidth: new RegExp(`${MODIFIER_PREFIX}ring-\\[(\\d+(?:\\.\\d+)?(?:px|rem|em)?)\\]`, 'g'),

  // Divide width: divide-x-[3px], divide-y-[2px]
  divideWidth: new RegExp(`${MODIFIER_PREFIX}divide-(?:x|y)-\\[([^\\]]+)\\]`, 'g'),

  // Outline width and offset: outline-[3px], outline-offset-[4px]
  outline: new RegExp(`${MODIFIER_PREFIX}outline(?:-offset)?-\\[(\\d+(?:\\.\\d+)?(?:px|rem|em)?)\\]`, 'g'),

  // Border width: border-[1.5px], border-t-[2px], border-x-[3px], etc.
  // Matches only size values (px, rem, em), not colors
  borderWidth: new RegExp(`${MODIFIER_PREFIX}border(?:-(?:t|r|b|l|x|y|s|e))?-\\[(\\d+(?:\\.\\d+)?(?:px|rem|em))\\]`, 'g'),

  // Aspect ratio: aspect-[2/0.5], aspect-[16/9]
  aspect: new RegExp(`${MODIFIER_PREFIX}aspect-\\[([^\\]]+)\\]`, 'g'),

  // Z-index: z-[100], -z-[1]
  zIndex: new RegExp(`${MODIFIER_PREFIX}${NEGATIVE_PREFIX}z-\\[([^\\]]+)\\]`, 'g'),

  // Flex/layout: basis-[25%], grow-[2], shrink-[0], order-[13], columns-[3]
  flexLayout: new RegExp(`${MODIFIER_PREFIX}${NEGATIVE_PREFIX}(?:basis|grow|shrink|order|columns)-\\[([^\\]]+)\\]`, 'g'),

  // Transform: translate-x-[10px], rotate-[45deg], scale-[1.1], skew-x-[12deg], origin-[center_bottom]
  transform: new RegExp(`${MODIFIER_PREFIX}${NEGATIVE_PREFIX}(?:translate-x|translate-y|rotate|scale|scale-x|scale-y|skew-x|skew-y|origin)-\\[([^\\]]+)\\]`, 'g'),

  // Filters: blur-[2px], brightness-[1.25], contrast-[1.1], saturate-[1.2], hue-rotate-[90deg], invert-[0.5], sepia-[0.75]
  // Note: Uses negative lookbehind to avoid matching backdrop-* variants
  filter: new RegExp(`${MODIFIER_PREFIX}(?<!backdrop-)(?:blur|brightness|contrast|saturate|hue-rotate|invert|sepia|grayscale)-\\[([^\\]]+)\\]`, 'g'),

  // Backdrop filters: backdrop-blur-[4px], backdrop-brightness-[0.5], etc.
  backdropFilter: new RegExp(`${MODIFIER_PREFIX}backdrop-(?:blur|brightness|contrast|saturate|hue-rotate|invert|sepia|grayscale|opacity)-\\[([^\\]]+)\\]`, 'g'),

  // Opacity: opacity-[0.85], opacity-[.5], opacity-[33%]
  opacity: new RegExp(`${MODIFIER_PREFIX}opacity-\\[([^\\]]+)\\]`, 'g'),

  // Typography: leading-[1.5], tracking-[0.02em], font-[500], underline-offset-[4px], indent-[2em]
  leading: new RegExp(`${MODIFIER_PREFIX}leading-\\[([^\\]]+)\\]`, 'g'),
  tracking: new RegExp(`${MODIFIER_PREFIX}tracking-\\[([^\\]]+)\\]`, 'g'),
  fontWeight: new RegExp(`${MODIFIER_PREFIX}font-\\[(\\d+)\\]`, 'g'),
  underlineOffset: new RegExp(`${MODIFIER_PREFIX}underline-offset-\\[([^\\]]+)\\]`, 'g'),
  indent: new RegExp(`${MODIFIER_PREFIX}indent-\\[([^\\]]+)\\]`, 'g'),

  // Line clamp: line-clamp-[3], line-clamp-[5]
  lineClamp: new RegExp(`${MODIFIER_PREFIX}line-clamp-\\[([^\\]]+)\\]`, 'g'),

  // Box shadow: shadow-[0_0_0_1px_hsl(...)], shadow-[0_35px_60px_-15px_rgba(...)]
  // Matches arbitrary box-shadow values (not color-only patterns)
  boxShadow: new RegExp(`${MODIFIER_PREFIX}shadow-\\[(\\d[^\\]]+)\\]`, 'g'),

  // Content: content-[''], content-['*'], content-['Hello']
  // Used with ::before and ::after pseudo-elements
  content: new RegExp(`${MODIFIER_PREFIX}content-\\[('[^']*'|"[^"]*"|[^\\]]+)\\]`, 'g'),

  // Stroke width: stroke-[2px], stroke-[1.5px] (not stroke color which matches color pattern)
  strokeWidth: new RegExp(`${MODIFIER_PREFIX}stroke-\\[(\\d+(?:\\.\\d+)?(?:px|rem|em))\\]`, 'g'),

  // Will-change: will-change-[transform], will-change-[opacity,transform]
  willChange: new RegExp(`${MODIFIER_PREFIX}will-change-\\[([^\\]]+)\\]`, 'g'),

  // List style: list-[upper-roman], list-[lower-alpha]
  listStyle: new RegExp(`${MODIFIER_PREFIX}list-\\[([^\\]]+)\\]`, 'g'),

  // Object position: object-[center_top], object-[25%_75%]
  objectPosition: new RegExp(`${MODIFIER_PREFIX}object-\\[([^\\]]+)\\]`, 'g'),

  // Cursor: cursor-[pointer], cursor-[url(hand.cur),_pointer], cursor-[grab]
  cursor: new RegExp(`${MODIFIER_PREFIX}cursor-\\[([^\\]]+)\\]`, 'g'),

  // Arbitrary CSS properties: [--custom-prop:value], [color:red]
  cssProperty: /\[(-{0,2}[\w-]+:[^\]]+)\]/g,

  // Other arbitrary values (catch-all)
  other: new RegExp(`${MODIFIER_PREFIX}[\\w-]+-\\[([^\\]]+)\\]`, 'g'),
};

export class ArbitraryValueDetector {
  private config: ArbitraryDetectorConfig;
  private filesPerClass = new Map<string, Set<string>>();

  constructor(config: ArbitraryDetectorConfig) {
    this.config = config;
  }

  async detect(): Promise<ArbitraryValue[]> {
    const files = await this.findSourceFiles();
    const arbitraryValues: ArbitraryValue[] = [];

    for (const file of files) {
      const values = this.scanFile(file);
      arbitraryValues.push(...values);
    }

    return arbitraryValues;
  }

  async detectAsDriftSignals(values?: ArbitraryValue[]): Promise<DriftSignal[]> {
    return this.valuesToDriftSignals(values ?? await this.detect());
  }

  private async findSourceFiles(): Promise<string[]> {
    const patterns = this.config.include || [
      '**/*.html',
      '**/*.jsx',
      '**/*.tsx',
      '**/*.vue',
      '**/*.svelte',
      '**/*.astro',
      '**/*.php',
      '**/*.blade.php',
      '**/*.erb',
      '**/*.twig',
      '**/*.cshtml',
    ];

    const ignore = this.config.exclude || [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/.next/**',
      '**/vendor/**',
    ];

    const allFiles: string[] = [];

    for (const pattern of patterns) {
      const matches = (await glob(pattern, {
        cwd: this.config.projectRoot,
        ignore,
        absolute: true,
      })).sort();
      allFiles.push(...matches);
    }

    return [...new Set(allFiles)];
  }

  private scanFile(filePath: string): ArbitraryValue[] {
    const content = readFileSync(filePath, 'utf-8');
    const relativePath = relative(this.config.projectRoot, filePath);
    // Icons, email templates, OG images and tests hold literals on purpose.
    if (classifyFileContext(relativePath, content)) return [];
    const lines = content.split('\n');
    const values: ArbitraryValue[] = [];
    const seen = new Set<string>(); // Track seen matches to avoid duplicates

    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
      const line = lines[lineNum]!;

      // Check for color arbitrary values (including with alpha modifiers)
      for (const match of line.matchAll(ARBITRARY_PATTERNS.color)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key) && this.isHardcodedColor(match[1]!)) {
          seen.add(key);
          values.push({
            type: 'color',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for type hint color syntax: bg-[color:rgba(...)], text-[color:hsl(...)]
      for (const match of line.matchAll(ARBITRARY_PATTERNS.typeHintColor)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        // The value inside color:... is always a color value
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'color',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for Tailwind v4 CSS variable syntax: w-(--button-width), h-(--header-height)
      for (const match of line.matchAll(TAILWIND_V4_PATTERNS.size)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          // Extract the CSS variable name from the parentheses
          const varMatch = fullClass.match(/\(--[\w-]+\)/);
          values.push({
            type: 'size',
            value: varMatch ? varMatch[0].slice(1, -1) : fullClass,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for Tailwind v4 spacing syntax: p-(--padding), m-(--margin), gap-(--gap)
      for (const match of line.matchAll(TAILWIND_V4_PATTERNS.spacing)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          const varMatch = fullClass.match(/\(--[\w-]+\)/);
          values.push({
            type: 'spacing',
            value: varMatch ? varMatch[0].slice(1, -1) : fullClass,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for Tailwind v4 color syntax: text-(--color), bg-(--background)
      for (const match of line.matchAll(TAILWIND_V4_PATTERNS.color)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          const varMatch = fullClass.match(/\(--[\w-]+\)/);
          values.push({
            type: 'css-property',
            value: varMatch ? varMatch[0].slice(1, -1) : fullClass,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for spacing arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.spacing)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'spacing',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for size arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.size)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'size',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for font size arbitrary values (typography, not layout size)
      for (const match of line.matchAll(ARBITRARY_PATTERNS.fontSize)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'typography',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for grid template arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.grid)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'grid',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for timing/animation arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.timing)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'timing',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for drop shadow arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.dropShadow)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'other',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for border-radius arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.borderRadius)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'border',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for ring width arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.ringWidth)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        // Only count as border if it's a size value, not a color
        if (!seen.has(key) && !this.isHardcodedColor(match[1]!)) {
          seen.add(key);
          values.push({
            type: 'border',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for divide width arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.divideWidth)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'border',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for outline arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.outline)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        // Only count as border if it's a size value, not a color
        if (!seen.has(key) && !this.isHardcodedColor(match[1]!)) {
          seen.add(key);
          values.push({
            type: 'border',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for border width arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.borderWidth)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'border',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for aspect ratio arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.aspect)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'layout',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for z-index arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.zIndex)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'layout',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for flex/layout arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.flexLayout)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'layout',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for transform arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.transform)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'transform',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for filter arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.filter)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'filter',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for backdrop filter arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.backdropFilter)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'filter',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for opacity arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.opacity)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'visual',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for leading (line-height) arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.leading)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'typography',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for tracking (letter-spacing) arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.tracking)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'typography',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for font-weight arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.fontWeight)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'typography',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for line-clamp arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.lineClamp)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'typography',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for box-shadow arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.boxShadow)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'visual',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for content arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.content)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'other',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for stroke width arbitrary values (not stroke color)
      for (const match of line.matchAll(ARBITRARY_PATTERNS.strokeWidth)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'border',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for will-change arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.willChange)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'other',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for list style arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.listStyle)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'other',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for object position arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.objectPosition)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'layout',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for cursor arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.cursor)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'other',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for underline-offset arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.underlineOffset)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'typography',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for text indent arbitrary values
      for (const match of line.matchAll(ARBITRARY_PATTERNS.indent)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'typography',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }

      // Check for arbitrary CSS properties
      for (const match of line.matchAll(ARBITRARY_PATTERNS.cssProperty)) {
        const fullClass = match[0];
        const key = `${lineNum}:${match.index}:${fullClass}`;
        if (!seen.has(key)) {
          seen.add(key);
          values.push({
            type: 'css-property',
            value: match[1]!,
            fullClass,
            file: relativePath,
            line: lineNum + 1,
            column: match.index! + 1,
          });
        }
      }
    }

    // Only literal design values (colour, spacing, font size, radius, shadow,
    // type scale, border width). Layout maths, mechanics, keywords and token
    // references are correct code, not drift.
    const judge = this.config.judge ?? defaultJudge;
    return values
      .filter((v) => isTailwindDesignValue(v.fullClass))
      // A comment or an optical nudge says the value is deliberate.
      .filter((v) => !judge(relativePath, v.line, v.fullClass, lines));
  }

  private isHardcodedColor(value: string): boolean {
    // Hex colors: #fff, #ff6b6b, #ffffff70
    if (/^#[0-9a-fA-F]{3,8}$/.test(value)) {
      return true;
    }

    // RGB/RGBA/HSL/HSLA functional colors
    if (/^(?:rgb|rgba|hsl|hsla)\s*\(/.test(value)) {
      return true;
    }

    // CSS variable references are OK
    if (/^var\(/.test(value)) {
      return false;
    }

    // color(...) function
    if (/^color\s*\(/.test(value)) {
      return true;
    }

    return false;
  }

  private valuesToDriftSignals(values: ArbitraryValue[]): DriftSignal[] {
    // How many files use each class (variants stripped): a value repeated
    // across the codebase is a step in the real scale, not a typo.
    const filesPerClass = new Map<string, Set<string>>();
    for (const v of values) {
      const key = baseClass(v.fullClass);
      const set = filesPerClass.get(key) ?? new Set<string>();
      set.add(v.file);
      filesPerClass.set(key, set);
    }
    this.filesPerClass = filesPerClass;

    const byFile = new Map<string, ArbitraryValue[]>();
    for (const value of values) {
      const existing = byFile.get(value.file) || [];
      existing.push(value);
      byFile.set(value.file, existing);
    }

    const signals: DriftSignal[] = [];

    for (const [file, fileValues] of byFile) {
      const colors = fileValues.filter(v => v.type === 'color');
      const spacing = fileValues.filter(v => v.type === 'spacing');
      const sizes = fileValues.filter(v => v.type === 'size');
      const grids = fileValues.filter(v => v.type === 'grid');
      const timing = fileValues.filter(v => v.type === 'timing');
      const cssProps = fileValues.filter(v => v.type === 'css-property');
      const borders = fileValues.filter(v => v.type === 'border');
      const layouts = fileValues.filter(v => v.type === 'layout');
      const transforms = fileValues.filter(v => v.type === 'transform');
      const filters = fileValues.filter(v => v.type === 'filter');
      const typography = fileValues.filter(v => v.type === 'typography');
      const visuals = fileValues.filter(v => v.type === 'visual');
      const others = fileValues.filter(v => v.type === 'other');

      if (colors.length > 0) {
        signals.push(this.createDriftSignal(
          'color',
          file,
          colors,
          `${colors.length} hardcoded color${colors.length > 1 ? 's' : ''} found. Use theme colors instead.`
        ));
      }

      if (spacing.length > 0) {
        signals.push(this.createDriftSignal(
          'spacing',
          file,
          spacing,
          `${spacing.length} arbitrary spacing value${spacing.length > 1 ? 's' : ''} found. Use theme spacing instead.`
        ));
      }

      if (sizes.length > 0) {
        signals.push(this.createDriftSignal(
          'size',
          file,
          sizes,
          `${sizes.length} arbitrary size value${sizes.length > 1 ? 's' : ''} found. Consider using theme values.`
        ));
      }

      if (grids.length > 0) {
        signals.push(this.createDriftSignal(
          'grid',
          file,
          grids,
          `${grids.length} arbitrary grid template${grids.length > 1 ? 's' : ''} found. Consider defining in theme.`
        ));
      }

      if (timing.length > 0) {
        signals.push(this.createDriftSignal(
          'timing',
          file,
          timing,
          `${timing.length} arbitrary timing value${timing.length > 1 ? 's' : ''} found. Consider using theme transitions.`
        ));
      }

      if (cssProps.length > 0) {
        signals.push(this.createDriftSignal(
          'css-property',
          file,
          cssProps,
          `${cssProps.length} arbitrary CSS propert${cssProps.length > 1 ? 'ies' : 'y'} found. Consider using utility classes.`
        ));
      }

      if (borders.length > 0) {
        signals.push(this.createDriftSignal(
          'border',
          file,
          borders,
          `${borders.length} arbitrary border value${borders.length > 1 ? 's' : ''} found. Consider using theme border tokens.`
        ));
      }

      if (layouts.length > 0) {
        signals.push(this.createDriftSignal(
          'layout',
          file,
          layouts,
          `${layouts.length} arbitrary layout value${layouts.length > 1 ? 's' : ''} found. Consider using theme values.`
        ));
      }

      if (transforms.length > 0) {
        signals.push(this.createDriftSignal(
          'transform',
          file,
          transforms,
          `${transforms.length} arbitrary transform value${transforms.length > 1 ? 's' : ''} found. Consider using theme transform values.`
        ));
      }

      if (filters.length > 0) {
        signals.push(this.createDriftSignal(
          'filter',
          file,
          filters,
          `${filters.length} arbitrary filter value${filters.length > 1 ? 's' : ''} found. Consider using theme filter values.`
        ));
      }

      if (typography.length > 0) {
        signals.push(this.createDriftSignal(
          'typography',
          file,
          typography,
          `${typography.length} arbitrary typography value${typography.length > 1 ? 's' : ''} found. Consider using theme typography tokens.`
        ));
      }

      if (visuals.length > 0) {
        signals.push(this.createDriftSignal(
          'visual',
          file,
          visuals,
          `${visuals.length} arbitrary visual value${visuals.length > 1 ? 's' : ''} found. Consider using theme opacity values.`
        ));
      }

      if (others.length > 0) {
        signals.push(this.createDriftSignal(
          'other',
          file,
          others,
          `${others.length} other arbitrary value${others.length > 1 ? 's' : ''} found. Review for theme consistency.`
        ));
      }
    }

    return signals;
  }

  private createDriftSignal(
    valueType: string,
    file: string,
    values: ArbitraryValue[],
    _legacyMessage: string
  ): DriftSignal {
    const source: DriftSource = {
      entityType: 'component',
      entityId: `tailwind:${file}`,
      entityName: file,
      location: `${file}:${values[0]!.line}`,
    };
    const repeated = (v: ArbitraryValue) => (this.filesPerClass.get(baseClass(v.fullClass))?.size ?? 1);
    const { message, fix, tokenSuggestions, proposals } = describeArbitraryValues(values, {
      themeColors: this.config.themeColors,
      themeSizes: this.config.themeSizes,
      replaced: this.config.replacedScales,
      designTokens: this.config.designTokens,
      filesUsing: repeated,
    });

    return {
      id: `drift:hardcoded-value:tailwind:${file}:${valueType}`,
      type: 'hardcoded-value',
      severity: valueType === 'color' ? 'warning' : 'info',
      source,
      message,
      details: {
        expected: 'Use Tailwind theme tokens',
        actual: `${values.length} arbitrary ${valueType} value${values.length === 1 ? '' : 's'}`,
        // One entry per class, so reports and reviewers can see exactly what was found.
        affectedFiles: values.map((v) => `${v.fullClass} (line ${v.line})`),
        suggestions: [fix, ...proposals, 'Add the value to your Tailwind theme if it is a real part of the design'],
        ...(tokenSuggestions.length > 0 ? { tokenSuggestions } : {}),
      },
      detectedAt: new Date(),
    };
  }
}

/** What kind of design value an arbitrary class sets, in plain words. */
export function arbitraryValueKind(fullClass: string): { kind: string; fix: string } {
  const parsed = parseArbitraryClass(fullClass);
  const u = parsed?.utility ?? '';
  const v = parsed?.value ?? '';
  const isColour = /^(#|rgb|hsl|oklch|oklab|lab|lch|hwb)/i.test(v.replace(/^color:/, ''));
  if (isColour) return { kind: 'colour', fix: 'a theme colour (bg-primary, text-muted-foreground) or a --color token' };
  if (/^rounded/.test(u)) return { kind: 'radius', fix: 'a radius from your theme or a --radius token' };
  if (u === 'text') return { kind: 'font size', fix: 'a step from your type scale or a font-size token' };
  if (u === 'leading') return { kind: 'line height', fix: 'a step from your line-height scale or a line-height token' };
  if (u === 'tracking') return { kind: 'letter spacing', fix: 'a tracking step (tracking-tight) or a letter-spacing token' };
  if (u === 'font') return { kind: 'font weight', fix: 'a weight step (font-medium, font-semibold)' };
  if (u === 'shadow' || u === 'drop-shadow') return { kind: 'shadow', fix: 'a theme shadow (shadow-sm, shadow-md) or a --shadow token' };
  if (/^(border|outline|ring|divide)/.test(u) && !/offset/.test(u)) return { kind: 'border width', fix: 'a border width step (border-2) or a token' };
  return { kind: 'spacing', fix: 'a step from your spacing scale or a --space token' };
}

/**
 * "Hardcoded radius: rounded-[2px], rounded-[3px]. Use a theme radius ..." rather
 * than "2 arbitrary border values found".
 */
export function describeArbitraryValues(
  values: ArbitraryValue[],
  options: { themeColors?: Map<string, string>; themeSizes?: ThemeSizes; replaced?: ReadonlySet<string>; filesUsing?: (v: ArbitraryValue) => number; designTokens?: TailwindDesignToken[] } = {},
): { message: string; fix: string; tokenSuggestions: string[]; proposals: string[] } {
  const classes = [...new Set(values.map((v) => baseClass(v.fullClass)))];
  const kinds = [...new Set(values.map((v) => arbitraryValueKind(v.fullClass).kind))];
  const first = arbitraryValueKind(values[0]!.fullClass);
  const label = kinds.length === 1 ? kinds[0]! : kinds.join(' / ');

  // Exact swaps: "pt-[4px] → pt-1". Font sizes note that text-* also sets a line height.
  const exact = new Map<string, string>();
  const proposals: string[] = [];
  // Keyed by the class as written (md:pt-[4px] -> md:pt-1) so an agent can replace it as is.
  const exactAsWritten = new Map<string, string>();
  for (const v of values) {
    const cls = baseClass(v.fullClass);
    const swap = tailwindFixClass(v, options);
    if (swap) {
      exactAsWritten.set(v.fullClass, swap);
      if (!exact.has(cls)) exact.set(cls, baseClass(swap));
      continue;
    }
    const files = options.filesUsing?.(v) ?? 1;
    if (files >= REPEATED_VALUE_FILES && !proposals.some((p) => p.startsWith(`${cls} `))) {
      proposals.push(`${cls} is used in ${files} files, so it looks like a real step: add it to your theme rather than snapping it to the nearest default, which would change how it looks`);
    }
  }
  const tokenSuggestions = [...exactAsWritten].map(([from, to]) =>
    /^text-(xs|sm|base|lg|xl|\dxl)$/.test(to.replace(/^.*:/, '').replace(/^!/, ''))
      ? `${from} → ${to} (same size; ${to.replace(/^.*:/, '')} also sets a line height)`
      : `${from} → ${to}`,
  );

  const shown = classes
    .slice(0, 4)
    .map((c) => (exact.has(c) ? `${c} (use ${exact.get(c)})` : c))
    .join(', ') + (classes.length > 4 ? ` and ${classes.length - 4} more` : '');
  const allExact = classes.every((c) => exact.has(c));
  const fix = allExact
    ? 'Use the matching scale class instead.'
    : kinds.length === 1
      ? `Use ${first.fix} instead.`
      : 'Use the matching theme values instead.';
  return { message: `Hardcoded ${label}: ${shown}. ${fix}`, fix, tokenSuggestions, proposals };
}

/** The class without variant prefixes (`md:hover:pt-[4px]` -> `pt-[4px]`). */
function baseClass(fullClass: string): string {
  return fullClass.replace(/^(?:(?:[^[\]:]|\[[^\]]*\])*:)*/, '');
}

/**
 * A class the file can take as written: a Tailwind theme class when one
 * maps the value, otherwise `bg-[var(--color-blue-6)]` for a design token.
 * Never `bg-color.blue.6`.
 */
function tailwindFixClass(
  value: ArbitraryValue,
  options: { themeColors?: Map<string, string>; themeSizes?: ThemeSizes; replaced?: ReadonlySet<string>; designTokens?: TailwindDesignToken[] },
): string | null {
  const parts = arbitraryParts(value.fullClass);
  if (!parts) return null;
  const exactOptions = { themeColors: options.themeColors, themeSizes: options.themeSizes, replaced: options.replaced };
  const hex = normalizeHexColor(parts.value.replace(/^(color|length|size|number|percentage):/, ""));
  if (hex && options.themeColors?.has(hex)) {
    const themed = exactTailwindClass(value.fullClass, exactOptions);
    if (themed) return themed;
  }
  const px = lengthPx(parts.value);
  if (px !== null && themeSizeHas(options.themeSizes, parts.utility, px)) {
    const themed = exactTailwindClass(value.fullClass, exactOptions);
    if (themed) return themed;
  }

  const available = options.designTokens ?? [];
  const varying = varyingTokenNames(available);
  const tokens = available.filter((token) => tokenIsFixed(token, varying));
  const build = (name: string) =>
    `${parts.prefix}${parts.important}${parts.negative}${parts.utility}-[${typeHint(parts.utility, parts.value)}var(${name})]${parts.modifier}${parts.importantAfter}`;

  if (hex) {
    const matches = tokens.filter((t) => t.value.type === "color" && t.value.hex && normalizeHexColor(t.value.hex) === hex && cssName(t, tokens));
    matches.sort((a, b) => compareTokenPreference(asDesignToken(a), asDesignToken(b)));
    const token = matches[0];
    const name = token ? cssName(token, tokens) : null;
    if (name) return build(name);
  }
  if (px !== null) {
    const family = lengthFamily(parts.utility);
    if (!family) return exactTailwindClass(value.fullClass, exactOptions);
    const matches = tokens.filter((t) => tokenLengthPx(t, family) === px && cssName(t, tokens));
    matches.sort((a, b) => compareTokenPreference(asDesignToken(a), asDesignToken(b)));
    const token = matches[0];
    const name = token ? cssName(token, tokens) : null;
    if (name) return build(name);
  }
  return exactTailwindClass(value.fullClass, exactOptions);
}

/** Rewrite an arbitrary class to a CSS variable, keeping the sign, variants, and type hint. */
export function rewriteArbitraryClassWithVar(fullClass: string, cssVar: string): string | null {
  const parts = arbitraryParts(fullClass);
  if (!parts) return null;
  const variable = cssVar.startsWith("var(") ? cssVar.slice(4, -1) : cssVar;
  if (!variable.startsWith("--")) return null;
  return `${parts.prefix}${parts.important}${parts.negative}${parts.utility}-[${typeHint(parts.utility, parts.value)}var(${variable})]${parts.modifier}${parts.importantAfter}`;
}

function arbitraryParts(fullClass: string): { prefix: string; important: string; importantAfter: string; negative: string; utility: string; value: string; modifier: string } | null {
  const prefix = /^(?:(?:[^[\]:]|\[[^\]]*\])*:)*/.exec(fullClass)?.[0] ?? "";
  let tail = fullClass.slice(prefix.length);
  const important = tail.startsWith("!") ? "!" : "";
  if (important) tail = tail.slice(1);
  const importantAfter = !important && tail.endsWith("!") ? "!" : "";
  if (importantAfter) tail = tail.slice(0, -1);
  const modifier = /\](\/[\w.[\]]+)$/.exec(tail)?.[1] ?? "";
  const body = modifier ? tail.slice(0, -modifier.length) : tail;
  const parsed = /^(-?)([a-z][\w-]*)-\[(.+)\]$/.exec(body);
  if (!parsed) return null;
  return { prefix, important, importantAfter, negative: parsed[1]!, utility: parsed[2]!, value: parsed[3]!.replace(/_/g, " "), modifier };
}

function cssName(token: TailwindDesignToken, all: TailwindDesignToken[]): string | null {
  if (token.name.startsWith("--")) return token.name;
  if (token.name.startsWith("$")) return null;
  const twin = all.find((candidate) => candidate.name.startsWith("--") && (candidate.aliases ?? []).includes(token.name));
  if (twin) return twin.name;
  const aliased = token.aliases?.find((name) => name.startsWith("--") && all.some((candidate) => candidate.name === name));
  if (aliased) return aliased;
  // Do not invent `--spacing-md` from a JSON path. An undeclared variable
  // replaces a working utility with a value the stylesheet never defines.
  return null;
}

function varyingTokenNames(tokens: TailwindDesignToken[]): Set<string> {
  const values = new Map<string, Set<string>>();
  for (const token of tokens) {
    const set = values.get(token.name) ?? new Set<string>();
    set.add(JSON.stringify(token.value));
    for (const alt of token.metadata?.alternateValues ?? []) set.add(JSON.stringify(alt));
    values.set(token.name, set);
  }
  return new Set([...values].filter(([, set]) => set.size > 1).map(([name]) => name));
}

function tokenIsFixed(token: TailwindDesignToken, varying: Set<string>): boolean {
  if (token.name.startsWith("--") && varying.has(token.name)) return false;
  const alternates = token.metadata?.alternateValues ?? [];
  if (alternates.length === 0) return true;
  // A semantic alias may follow the theme. A generated twin or a bare CSS
  // variable that changes value is not a replacement for a fixed literal.
  if (token.metadata?.generatedCssVariable || token.name.startsWith("--")) return false;
  return (token.aliases?.length ?? 0) > 0;
}

function asDesignToken(token: TailwindDesignToken): DesignToken {
  return {
    id: token.name,
    name: token.name,
    category: (token.category as DesignToken["category"]) ?? "other",
    value: token.value as DesignToken["value"],
    source: { type: "json", path: "tokens.json" },
    aliases: token.aliases ?? [],
    usedBy: [],
    metadata: token.metadata ?? {},
    scannedAt: new Date(0),
  };
}

function typeHint(utility: string, value: string): string {
  if (lengthHint(utility, value)) return "length:";
  const bare = value.replace(/^color:/, "");
  if ((utility === "shadow" || utility === "drop-shadow") && /^(#|rgb|hsl|oklch|oklab|lab|lch|hwb)/i.test(bare)) return "color:";
  return "";
}

function lengthHint(utility: string, value: string): boolean {
  const bare = value.replace(/^(color|length|size|number|percentage):/, "");
  if (!/^-?(?:\d|\.\d)/.test(bare)) return false;
  return utility === "text" || utility === "leading" || utility === "tracking"
    || /^(border|outline|ring|divide)(-|$)/.test(utility);
}

function lengthFamily(utility: string): "radius" | "font" | "leading" | "tracking" | "border" | "spacing" | null {
  if (/^rounded/.test(utility)) return "radius";
  if (utility === "text") return "font";
  if (utility === "leading") return "leading";
  if (utility === "tracking") return "tracking";
  if (/^(border|outline|ring|divide)(-|$)/.test(utility)) return "border";
  if (/^(p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me|gap|gap-x|gap-y|space-x|space-y|inset|inset-x|inset-y|top|right|bottom|left|start|end|scroll-)/.test(utility)) {
    return "spacing";
  }
  return null;
}

function lengthPx(value: string): number | null {
  const m = /^(-?\d*\.?\d+)px$/.exec(value.trim());
  return m ? parseFloat(m[1]!) : null;
}

function themeSizeHas(sizes: ThemeSizes | undefined, utility: string, px: number): boolean {
  if (!sizes) return false;
  if (utility === "text") return sizes.text.has(px);
  if (/^rounded/.test(utility)) return sizes.radius.has(px);
  return sizes.spacing.has(px);
}

function tokenLengthPx(
  token: { name: string; category?: string; value: { type: string; value?: unknown; unit?: string } },
  family: "radius" | "font" | "leading" | "tracking" | "border" | "spacing",
): number | null {
  const n = token.name.toLowerCase();
  if (family === "radius" && !/radius|rounded/.test(n)) return null;
  if (family === "font" && !/font-?size|fontsize/.test(n)) return null;
  if (family === "leading" && !/line-?height|leading/.test(n)) return null;
  if (family === "tracking" && !/letter-?spacing|tracking/.test(n)) return null;
  if (family === "border" && (/radius|rounded/.test(n) || !(/border|outline|ring|stroke/.test(n) || token.category === "border"))) return null;
  if (family === "spacing" && (/radius|rounded|font|border|outline|ring/.test(n) || token.category === "typography" || token.category === "border")) return null;
  if (token.value.type === "spacing" && typeof token.value.value === "number") {
    if (token.value.unit === "em") return null;
    return token.value.unit === "rem" ? token.value.value * 16 : token.value.value;
  }
  if (token.value.type === "raw" && typeof token.value.value === "string") {
    const m = /^(-?\d*\.?\d+)(px|rem)$/.exec(token.value.value.trim());
    if (!m) return null;
    return m[2] === "rem" ? parseFloat(m[1]!) * 16 : parseFloat(m[1]!);
  }
  return null;
}
