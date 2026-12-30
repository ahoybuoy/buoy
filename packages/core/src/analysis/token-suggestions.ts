/**
 * Token suggestion utilities for finding design token replacements
 * for hardcoded values in components.
 */
import type { DesignToken } from "../models/index.js";
import { suggestableTokens } from "../models/index.js";
import { compareTokenPreference, resolveTokenAliases } from "../tokens/aliases.js";
import { TOKEN_SUGGESTION_CONFIG } from "./config.js";

/** What kind of decision a size value or token encodes. */
export type SizeFamily = "spacing" | "radius" | "sizing" | "typography" | "other";

/**
 * Key for {@link TokenSuggestionService.generateTokenSuggestions}: the same
 * value means different things on different properties (8px padding is a
 * spacing step, 8px border-radius is a radius), so suggestions are per pair.
 */
export function tokenSuggestionKey(property: string, value: string): string {
  return `${property}\u0000${value}`;
}

/** The family a CSS/JSX property's size value belongs to. */
export function propertySizeFamily(property: string): SizeFamily {
  const p = property.toLowerCase().replace(/[-_\s]/g, "");
  if (p.includes("radius") || p.startsWith("rounded")) return "radius";
  if (p.includes("font") || p === "lineheight" || p === "letterspacing" || p === "leading" || p === "tracking") {
    return "typography";
  }
  if (/^(min|max)?(width|height|blocksize|inlinesize)$/.test(p) || p === "size" || p === "w" || p === "h") {
    return "sizing";
  }
  if (p.includes("border") || p.includes("outline") || p.includes("shadow") || p.includes("stroke")) return "other";
  return "spacing";
}

/** The family a token belongs to, from its category and then its name. */
export function tokenSizeFamily(token: DesignToken): SizeFamily | "unknown" {
  const name = token.name.toLowerCase();
  if (/radius|rounded/.test(name)) return "radius";
  switch (token.category) {
    case "spacing":
      return "spacing";
    case "sizing":
      return "sizing";
    case "typography":
      return "typography";
    case "border":
    case "shadow":
    case "motion":
    case "zIndex":
    case "color":
      return "other";
  }
  if (/font|text|leading|line-?height|tracking|letter/.test(name)) return "typography";
  if (/shadow|border|outline|ring|stroke|z-?index|duration|delay|ease|opacity/.test(name)) return "other";
  if (/space|spacing|gap|gutter|inset|padding|margin|stack/.test(name)) return "spacing";
  if (/size|width|height|container|screen|breakpoint/.test(name)) return "sizing";
  return "unknown";
}

export interface TokenSuggestion {
  hardcodedValue: string;
  suggestedToken: string;
  tokenValue: string;
  confidence: number;
}

/**
 * Service for finding design token suggestions to replace hardcoded values
 */
export class TokenSuggestionService {
  /**
   * Find token suggestions for a hardcoded color value
   */
  findColorTokenSuggestions(
    hardcodedValue: string,
    tokens: DesignToken[],
    maxSuggestions: number = TOKEN_SUGGESTION_CONFIG.maxSuggestions,
  ): TokenSuggestion[] {
    const suggestions: TokenSuggestion[] = [];
    const normalizedInput = this.normalizeColor(hardcodedValue);

    if (!normalizedInput) return suggestions;

    tokens = resolveTokenAliases(tokens);
    for (const token of tokens) {
      if (token.value.type !== "color") continue;

      const tokenHex = token.value.hex.toLowerCase();
      const similarity = this.colorSimilarity(normalizedInput, tokenHex);

      if (similarity >= TOKEN_SUGGESTION_CONFIG.colorSimilarityThreshold) {
        // Only suggest tokens with >= 80% similarity
        suggestions.push({
          hardcodedValue,
          suggestedToken: token.name,
          tokenValue: token.value.hex,
          confidence: similarity,
        });
      }
    }

    // Sort by confidence, then semantic-over-primitive, then name.
    return suggestions
      .sort((a, b) => compareSuggestions(a, b, tokens))
      .slice(0, maxSuggestions);
  }

  /**
   * Find token suggestions for a hardcoded spacing value
   */
  findSpacingTokenSuggestions(
    hardcodedValue: string,
    tokens: DesignToken[],
    maxSuggestions: number = TOKEN_SUGGESTION_CONFIG.maxSuggestions,
    options?: { categoryFilter?: string; families?: Array<SizeFamily | "unknown"> },
  ): TokenSuggestion[] {
    const suggestions: TokenSuggestion[] = [];
    const normalizedInput = this.normalizeSpacing(hardcodedValue);

    if (normalizedInput === null) return suggestions;

    tokens = resolveTokenAliases(tokens);
    for (const token of tokens) {
      // Skip tokens that don't match the category filter when provided
      if (options?.categoryFilter && token.category !== options.categoryFilter) continue;
      // Skip tokens for a different kind of decision (a radius for a padding)
      if (options?.families && !options.families.includes(tokenSizeFamily(token))) continue;

      let tokenPx: number | null = null;
      let displayValue: string;

      if (token.value.type === "spacing") {
        const tokenValue = token.value.value;
        const tokenUnit = token.value.unit;
        tokenPx = this.toPx(tokenValue, tokenUnit);
        displayValue = `${tokenValue}${tokenUnit}`;
      } else if (token.value.type === "raw") {
        // Try to parse raw values as spacing (handles rem/px/em values
        // from tokens that weren't categorized as spacing)
        const parsed = this.normalizeSpacing(token.value.value);
        if (parsed === null) continue;
        tokenPx = parsed;
        displayValue = token.value.value;
      } else {
        continue;
      }

      // Convert to comparable units (px)
      const similarity =
        1 -
        Math.abs(normalizedInput - tokenPx) /
          Math.max(normalizedInput, tokenPx, 1);

      if (similarity >= TOKEN_SUGGESTION_CONFIG.spacingSimilarityThreshold) {
        // Only suggest tokens with >= 90% similarity for spacing
        suggestions.push({
          hardcodedValue,
          suggestedToken: token.name,
          tokenValue: displayValue,
          confidence: similarity,
        });
      }
    }

    // Sort by confidence, then semantic-over-primitive, then name.
    return suggestions
      .sort((a, b) => compareSuggestions(a, b, tokens))
      .slice(0, maxSuggestions);
  }

  /**
   * Generate actionable suggestions for hardcoded values
   */
  generateTokenSuggestions(
    hardcodedValues: Array<{
      type: string;
      value: string;
      property: string;
      location: string;
    }>,
    allTokens: DesignToken[],
  ): Map<string, TokenSuggestion[]> {
    // Resolve DTCG aliases first so a semantic token can match the hex it
    // points at. Semantic aliases stay eligible when a dark theme changes
    // them; a CSS variable that is white only in light mode does not.
    const tokens = suggestableTokens(resolveTokenAliases(allTokens));
    // Keyed by tokenSuggestionKey(property, value).
    const suggestions = new Map<string, TokenSuggestion[]>();

    for (const hv of hardcodedValues) {
      let tokenSuggestions: TokenSuggestion[] = [];

      if (hv.type === "color") {
        tokenSuggestions = this.findColorTokenSuggestions(hv.value, tokens);
      } else if (hv.type === "fontSize") {
        // For font sizes, prefer typography tokens over spacing tokens
        tokenSuggestions = this.findSpacingTokenSuggestions(hv.value, tokens, undefined, { families: ["typography"] });
        if (tokenSuggestions.length === 0) {
          // No typography tokens match — don't fall back to spacing tokens
          // since suggesting --spacing-3-5 for a 14px font-size is misleading
        }
      } else if (/radius|rounded/i.test(hv.property)) {
        tokenSuggestions = this.findSpacingTokenSuggestions(hv.value, tokens, undefined, { families: ["radius"] });
      } else if (hv.type === "border") {
        // Border width (`bd={2}`, `borderWidth`) is not a radius. A radius
        // token with the same pixel value is the wrong replacement.
        tokenSuggestions = [];
      } else if (hv.type === "spacing") {
        // Only offer a token that encodes the same kind of decision as the
        // property: padding/margin/gap take spacing steps, border-radius takes
        // a radius, width/height take sizes. A same-valued token from another
        // family (8px padding -> --radius) is a wrong fix, so offer none.
        const family = propertySizeFamily(hv.property);
        if (family === "other") {
          tokenSuggestions = [];
        } else {
          tokenSuggestions = this.findSpacingTokenSuggestions(hv.value, tokens, undefined, { families: [family] });
          if (tokenSuggestions.length === 0 && family !== "radius") {
            // Uncategorised tokens (no category, no telling name) are the
            // only fallback; never another family's tokens.
            tokenSuggestions = this.findSpacingTokenSuggestions(hv.value, tokens, undefined, { families: ["unknown"] });
          }
        }
      }

      if (tokenSuggestions.length > 0) {
        suggestions.set(tokenSuggestionKey(hv.property, hv.value), tokenSuggestions);
      }
    }

    return suggestions;
  }

  /**
   * Normalize a color string to hex format
   */
  normalizeColor(color: string): string | null {
    if (!color || typeof color !== "string") return null;
    const trimmed = color.trim().toLowerCase();

    // Already hex
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
      return trimmed;
    }
    if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
      // Expand shorthand hex
      return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
    }

    // 8-digit hex with alpha - strip alpha channel
    if (/^#[0-9a-f]{8}$/i.test(trimmed)) {
      return trimmed.slice(0, 7);
    }

    // RGB/RGBA
    const rgbMatch = trimmed.match(
      /rgba?\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/,
    );
    if (rgbMatch) {
      const r = parseInt(rgbMatch[1]!, 10).toString(16).padStart(2, "0");
      const g = parseInt(rgbMatch[2]!, 10).toString(16).padStart(2, "0");
      const b = parseInt(rgbMatch[3]!, 10).toString(16).padStart(2, "0");
      return `#${r}${g}${b}`;
    }

    // HSL/HSLA
    const hslMatch = trimmed.match(
      /hsla?\s*\(\s*(\d+)\s*,\s*(\d+)%\s*,\s*(\d+)%(?:\s*,\s*[\d.]+)?\s*\)/,
    );
    if (hslMatch) {
      const h = parseInt(hslMatch[1]!, 10);
      const s = parseInt(hslMatch[2]!, 10);
      const l = parseInt(hslMatch[3]!, 10);
      return this.hslToHex(h, s, l);
    }

    // Named CSS colors
    const namedColor = this.resolveNamedColor(trimmed);
    if (namedColor) return namedColor;

    return null;
  }

  /**
   * Convert HSL to hex color
   */
  private hslToHex(h: number, s: number, l: number): string {
    const sNorm = s / 100;
    const lNorm = l / 100;

    const c = (1 - Math.abs(2 * lNorm - 1)) * sNorm;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = lNorm - c / 2;

    let r = 0,
      g = 0,
      b = 0;
    if (h < 60) {
      r = c;
      g = x;
      b = 0;
    } else if (h < 120) {
      r = x;
      g = c;
      b = 0;
    } else if (h < 180) {
      r = 0;
      g = c;
      b = x;
    } else if (h < 240) {
      r = 0;
      g = x;
      b = c;
    } else if (h < 300) {
      r = x;
      g = 0;
      b = c;
    } else {
      r = c;
      g = 0;
      b = x;
    }

    const toHex = (n: number) =>
      Math.round((n + m) * 255)
        .toString(16)
        .padStart(2, "0");
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }

  /**
   * Resolve named CSS colors to hex
   */
  private resolveNamedColor(name: string): string | null {
    const colors: Record<string, string> = {
      // Primary colors
      red: "#ff0000",
      green: "#008000",
      blue: "#0000ff",
      // Common colors
      white: "#ffffff",
      black: "#000000",
      gray: "#808080",
      grey: "#808080",
      // Extended colors
      orange: "#ffa500",
      yellow: "#ffff00",
      purple: "#800080",
      pink: "#ffc0cb",
      cyan: "#00ffff",
      magenta: "#ff00ff",
      // Design-specific
      rebeccapurple: "#663399",
      dodgerblue: "#1e90ff",
      tomato: "#ff6347",
      coral: "#ff7f50",
      gold: "#ffd700",
      silver: "#c0c0c0",
      navy: "#000080",
      teal: "#008080",
      maroon: "#800000",
      olive: "#808000",
      transparent: "#00000000",
    };
    return colors[name] ?? null;
  }

  /**
   * Calculate color similarity (0-1) between two hex colors
   */
  colorSimilarity(hex1: string, hex2: string): number {
    const rgb1 = this.hexToRgb(hex1);
    const rgb2 = this.hexToRgb(hex2);

    if (!rgb1 || !rgb2) return 0;

    // Calculate Euclidean distance in RGB space
    const distance = Math.sqrt(
      Math.pow(rgb1.r - rgb2.r, 2) +
        Math.pow(rgb1.g - rgb2.g, 2) +
        Math.pow(rgb1.b - rgb2.b, 2),
    );

    // Max distance is sqrt(255^2 * 3) ≈ 441.67
    const maxDistance = 441.67;
    return 1 - distance / maxDistance;
  }

  /**
   * Convert hex to RGB
   */
  hexToRgb(hex: string): { r: number; g: number; b: number } | null {
    const match = hex.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!match) return null;
    return {
      r: parseInt(match[1]!, 16),
      g: parseInt(match[2]!, 16),
      b: parseInt(match[3]!, 16),
    };
  }

  /**
   * Normalize a spacing string to pixels
   */
  normalizeSpacing(value: string): number | null {
    if (!value || typeof value !== "string") return null;
    const match = value.trim().match(/^(-?[\d.]+)\s*(px|rem|em)?$/i);
    if (!match) return null;

    const num = parseFloat(match[1]!);
    const unit = (match[2] || "px").toLowerCase();

    return this.toPx(num, unit as "px" | "rem" | "em");
  }

  /**
   * Convert spacing value to pixels
   */
  toPx(value: number, unit: "px" | "rem" | "em"): number {
    switch (unit) {
      case "rem":
        return value * TOKEN_SUGGESTION_CONFIG.baseFontSizePx;
      case "em":
        return value * TOKEN_SUGGESTION_CONFIG.baseFontSizePx;
      default:
        return value;
    }
  }
}

function compareSuggestions(a: TokenSuggestion, b: TokenSuggestion, tokens: DesignToken[]): number {
  const diff = b.confidence - a.confidence;
  if (diff !== 0) return diff;
  const tokenA = tokens.find((t) => t.name === a.suggestedToken);
  const tokenB = tokens.find((t) => t.name === b.suggestedToken);
  if (tokenA && tokenB) return compareTokenPreference(tokenA, tokenB);
  return a.suggestedToken.localeCompare(b.suggestedToken);
}

/**
 * Neighbours of a size that sits between two scale steps, e.g. 5px between
 * radius.sm (4) and radius.md (6). Empty when an exact token exists.
 */
export function sizeNeighbors(
  value: string,
  tokens: DesignToken[],
  family: "spacing" | "radius" | "typography" | "sizing",
): TokenSuggestion[] {
  const service = new TokenSuggestionService();
  const px = service.normalizeSpacing(value);
  if (px === null) return [];
  const resolved = suggestableTokens(resolveTokenAliases(tokens));
  const candidates: Array<TokenSuggestion & { px: number }> = [];
  for (const token of resolved) {
    if (tokenSizeFamily(token) !== family && !(family === "typography" && token.category === "typography")) continue;
    let tokenPx: number | null = null;
    let display = "";
    if (token.value.type === "spacing") {
      tokenPx = service.toPx(token.value.value, token.value.unit);
      display = `${token.value.value}${token.value.unit}`;
    } else if (token.value.type === "raw") {
      tokenPx = service.normalizeSpacing(String(token.value.value));
      display = String(token.value.value);
    }
    if (tokenPx === null) continue;
    if (tokenPx === px) return [];
    candidates.push({
      hardcodedValue: value,
      suggestedToken: token.name,
      tokenValue: display,
      confidence: 1 - Math.abs(px - tokenPx) / Math.max(px, tokenPx, 1),
      px: tokenPx,
    });
  }
  const byStep = (a: TokenSuggestion & { px: number }, b: TokenSuggestion & { px: number }, nearer: "below" | "above") => {
    const step = nearer === "below" ? b.px - a.px : a.px - b.px;
    if (step !== 0) return step;
    const tokenA = resolved.find((t) => t.name === a.suggestedToken);
    const tokenB = resolved.find((t) => t.name === b.suggestedToken);
    if (tokenA && tokenB) return compareTokenPreference(tokenA, tokenB);
    return a.suggestedToken.localeCompare(b.suggestedToken);
  };
  const below = candidates.filter((c) => c.px < px).sort((a, b) => byStep(a, b, "below"))[0];
  const above = candidates.filter((c) => c.px > px).sort((a, b) => byStep(a, b, "above"))[0];
  // A value outside the scale is not "between" steps. Name the nearest step
  // only when it is a 1px near miss; 500px next to a 64px step is not.
  if (below && above) {
    return [below, above].map(({ px: _px, ...rest }) => rest);
  }
  const edge = below ?? above;
  if (!edge || Math.abs(edge.px - px) > 1) return [];
  const { px: _px, ...rest } = edge;
  return [rest];
}
