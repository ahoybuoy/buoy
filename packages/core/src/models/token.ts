import { z } from 'zod';

// Token value types
export const ColorValueSchema = z.object({
  type: z.literal('color'),
  hex: z.string(),
  rgba: z.object({
    r: z.number(),
    g: z.number(),
    b: z.number(),
    a: z.number(),
  }).optional(),
});

export const SpacingValueSchema = z.object({
  type: z.literal('spacing'),
  value: z.number(),
  unit: z.enum(['px', 'rem', 'em']),
});

export const TypographyValueSchema = z.object({
  type: z.literal('typography'),
  fontFamily: z.string(),
  fontSize: z.number(),
  fontWeight: z.number(),
  lineHeight: z.number().optional(),
  letterSpacing: z.number().optional(),
});

export const ShadowValueSchema = z.object({
  type: z.literal('shadow'),
  x: z.number(),
  y: z.number(),
  blur: z.number(),
  spread: z.number(),
  color: z.string(),
});

export const BorderValueSchema = z.object({
  type: z.literal('border'),
  width: z.number(),
  style: z.enum(['solid', 'dashed', 'dotted', 'none']),
  color: z.string(),
  radius: z.number().optional(),
});

export const RawValueSchema = z.object({
  type: z.literal('raw'),
  value: z.string(),
});

export const TokenValueSchema = z.discriminatedUnion('type', [
  ColorValueSchema,
  SpacingValueSchema,
  TypographyValueSchema,
  ShadowValueSchema,
  BorderValueSchema,
  RawValueSchema,
]);

// Token source types
export const CssTokenSourceSchema = z.object({
  type: z.literal('css'),
  path: z.string(),
  selector: z.string().optional(),
  line: z.number().optional(),
});

export const JsonTokenSourceSchema = z.object({
  type: z.literal('json'),
  path: z.string(),
  key: z.string().optional(),
});

export const ScssTokenSourceSchema = z.object({
  type: z.literal('scss'),
  path: z.string(),
  variableName: z.string(),
  line: z.number().optional(),
});

export const FigmaTokenSourceSchema = z.object({
  type: z.literal('figma'),
  fileKey: z.string(),
  variableId: z.string().optional(),
  collectionName: z.string().optional(),
});

export const TypeScriptTokenSourceSchema = z.object({
  type: z.literal('typescript'),
  path: z.string(),
  typeName: z.string(),
  line: z.number().optional(),
});

export const TokenSourceSchema = z.discriminatedUnion('type', [
  CssTokenSourceSchema,
  JsonTokenSourceSchema,
  ScssTokenSourceSchema,
  FigmaTokenSourceSchema,
  TypeScriptTokenSourceSchema,
]);

// Token category
export const TokenCategorySchema = z.enum([
  'color',
  'spacing',
  'typography',
  'shadow',
  'border',
  'sizing',
  'motion',
  'zIndex',
  'other',
]);

// Token metadata
export const TokenMetadataSchema = z.object({
  deprecated: z.boolean().optional(),
  deprecationReason: z.string().optional(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  /**
   * Other values the same token is given in the same file, e.g. under
   * `.theme--dark` or a media query. A token that changes value is not a
   * safe replacement for a fixed literal: `#fff` stays white in dark mode,
   * a token that is white only in light mode does not.
   */
  alternateValues: z.array(z.unknown()).optional(),
  /** Other files that define this token with the same value (kept once). */
  alsoDefinedIn: z.array(z.string()).optional(),
  /**
   * A member of a union type that names a choice (`'open'` in
   * `type Status = 'open' | 'closed'`, `'primary'` in a ButtonColor) rather
   * than holding a design value. Scans keep it; token counts leave it out
   * (designValueTokens).
   */
  nameOnly: z.boolean().optional(),
  /**
   * A CSS custom-property twin generated from a token path
   * (`withCssVariableAliases`). It is not a semantic alias: if the source
   * value changes by theme, the twin stays withheld.
   */
  generatedCssVariable: z.boolean().optional(),
});

// Main Token schema
export const DesignTokenSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: TokenCategorySchema,
  value: TokenValueSchema,
  source: TokenSourceSchema,
  aliases: z.array(z.string()),
  usedBy: z.array(z.string()),
  metadata: TokenMetadataSchema,
  scannedAt: z.date(),
});

// Types
export type ColorValue = z.infer<typeof ColorValueSchema>;
export type SpacingValue = z.infer<typeof SpacingValueSchema>;
export type TypographyValue = z.infer<typeof TypographyValueSchema>;
export type ShadowValue = z.infer<typeof ShadowValueSchema>;
export type BorderValue = z.infer<typeof BorderValueSchema>;
export type RawValue = z.infer<typeof RawValueSchema>;
export type TokenValue = z.infer<typeof TokenValueSchema>;
export type CssTokenSource = z.infer<typeof CssTokenSourceSchema>;
export type JsonTokenSource = z.infer<typeof JsonTokenSourceSchema>;
export type ScssTokenSource = z.infer<typeof ScssTokenSourceSchema>;
export type FigmaTokenSource = z.infer<typeof FigmaTokenSourceSchema>;
export type TypeScriptTokenSource = z.infer<typeof TypeScriptTokenSourceSchema>;
export type TokenSource = z.infer<typeof TokenSourceSchema>;
export type TokenCategory = z.infer<typeof TokenCategorySchema>;
export type TokenMetadata = z.infer<typeof TokenMetadataSchema>;
export type DesignToken = z.infer<typeof DesignTokenSchema>;

// Helper to create token ID
export function createTokenId(source: TokenSource, name: string): string {
  switch (source.type) {
    case 'css':
      return `css:${source.path}:${name}`;
    case 'json':
      return `json:${source.path}:${name}`;
    case 'scss':
      return `scss:${source.path}:${source.variableName}`;
    case 'figma':
      return `figma:${source.fileKey}:${source.variableId || name}`;
    case 'typescript':
      return `typescript:${source.path}:${source.typeName}:${name}`;
  }
}

/**
 * Tokens that are a safe one-for-one replacement for a fixed literal. A token
 * whose value changes (a `.dark-mode` block, a media query, another file
 * giving the same name a different value) is not: `#fff` stays white in dark
 * mode, `var(--color-surface)` turns #1e1e1f. The cloud scanner marks these
 * 'varies' for the same reason.
 */
export function fixedValueTokens<T extends DesignToken>(tokens: T[]): T[] {
  const values = new Map<string, Set<string>>();
  for (const token of tokens) {
    const set = values.get(token.name) ?? new Set<string>();
    set.add(tokenValueKey(token.value));
    for (const alt of token.metadata?.alternateValues ?? []) set.add(tokenValueKey(alt));
    values.set(token.name, set);
  }
  return tokens.filter((token) => (values.get(token.name)?.size ?? 0) <= 1);
}

/**
 * Tokens a hardcoded literal may be rewritten to. Semantic aliases stay
 * eligible even when a dark theme gives the same name another value: the
 * point of the alias is to follow that theme. A CSS variable that is white
 * only in light mode is still withheld.
 */
export function suggestableTokens<T extends DesignToken>(tokens: T[]): T[] {
  const fixed = new Set(fixedValueTokens(tokens).map((token) => token.id));
  return tokens.filter((token) => {
    if (token.metadata?.generatedCssVariable) return fixed.has(token.id);
    return fixed.has(token.id) || (token.aliases?.length ?? 0) > 0;
  });
}

// Units a design length, duration, angle or ratio is written in.
const NUMBER_WITH_UNIT = /^[+-]?(\d+\.?\d*|\.\d+)(px|r?em|%|v(h|w|min|max)|[dls]v([hw]|min|max)|cq([whib]|min|max)|ch|ex|lh|pt|pc|cm|mm|fr|m?s|deg|rad|grad|turn)?$/i;
const HEX_COLOR = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const VALUE_FUNCTION = /^(rgba?|hsla?|hwb|(ok)?lab|(ok)?lch|color|color-mix|light-dark|(repeating-)?(linear|radial|conic)-gradient|calc|min|max|clamp|var|env|cubic-bezier|steps)\(.*\)$/i;
const GENERIC_FONT_FAMILY = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-(serif|sans-serif|monospace|rounded)|emoji|math|fangsong)$/i;
// Words that sit between values in a shadow or border shorthand.
const SHORTHAND_WORD = /^(inset|solid|dashed|dotted|double|groove|ridge|none)$/i;
// CSS colour keywords. Inside a shorthand with a length (`1px solid red`)
// they are the colour; alone they stay names for a choice.
const COLOR_KEYWORDS = new Set(
  ("transparent currentcolor aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue " +
    "blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue " +
    "darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid " +
    "darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink " +
    "deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold " +
    "goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush " +
    "lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey " +
    "lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime " +
    "limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen " +
    "mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin " +
    "navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise " +
    "palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue " +
    "saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow " +
    "springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen").split(" "),
);

/** Split on `separator` outside parentheses: `rgba(0, 0, 0, .1)` stays whole. */
function splitOutsideParens(value: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && separator.test(ch)) {
      if (current.trim()) parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function isValueAtom(part: string): boolean {
  return NUMBER_WITH_UNIT.test(part) || HEX_COLOR.test(part) || VALUE_FUNCTION.test(part);
}

/**
 * Whether a literal is itself a design value: a colour (`#ff4f00`,
 * `rgb(...)`, `oklch(...)`), a number or a number with a unit (`4px`,
 * `1.5rem`, `200ms`, `400`), a shadow or border shorthand
 * (`0 1px 2px rgba(0,0,0,.1)`, `1px solid #ccc`), a gradient, an easing
 * function, or a font stack ending in a generic family (`Inter, sans-serif`).
 * A bare word is a name for a choice (`open`, `primary`, `sm`), even one CSS
 * also knows as a colour (`red`): unions use words as names. In a shorthand
 * with a length, a colour keyword is the colour (`1px solid red`).
 */
export function isDesignValueLiteral(literal: string): boolean {
  const value = literal.trim();
  if (!value) return false;
  const items = splitOutsideParens(value, /,/);
  if (items.length > 0 && GENERIC_FONT_FAMILY.test(items[items.length - 1]!.replace(/^['"]|['"]$/g, ""))) return true;
  // Every comma-separated item (a layered shadow has several) is values,
  // with shorthand words between them.
  return items.length > 0 && items.every((item) => {
    const parts = splitOutsideParens(item, /\s/);
    return parts.some(isValueAtom) &&
      parts.every((part) => isValueAtom(part) || SHORTHAND_WORD.test(part) || COLOR_KEYWORDS.has(part.toLowerCase()));
  });
}

/**
 * The tokens that hold design values: what health scores, summaries and the
 * unused-token check count. Union members that name a choice
 * (`metadata.nameOnly`) stay in the scan but are not design tokens:
 * `type Status = 'open' | 'closed'` defines no value a literal could use.
 */
export function designValueTokens<T extends Pick<DesignToken, "metadata">>(tokens: readonly T[]): T[] {
  return tokens.filter((token) => !token.metadata?.nameOnly);
}

/**
 * One spelling per colour. Hex is lower-cased, 3 and 4 digits are expanded
 * and an opaque alpha (ff) is dropped: #fff, #FFFF and #ffffffff are
 * #ffffff, and #ffffff80 stays apart. Any other colour keeps its characters
 * with its spacing made uniform: rgba( 0, 0, 0, .5 ) is rgba(0,0,0,.5), and
 * rgb(1 23 4) is not rgb(12 3 4).
 */
export function canonicalColor(text: string): string {
  const h = text.trim().toLowerCase();
  if (/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(h)) {
    let digits = h.slice(1);
    if (digits.length <= 4) digits = [...digits].map((c) => c + c).join('');
    if (digits.length === 8 && digits.endsWith('ff')) digits = digits.slice(0, 6);
    return `#${digits}`;
  }
  return h.replace(/\s+/g, ' ').replace(/ ?([(),/]) ?/g, '$1');
}

/**
 * One key per value, to tell a value that changes from one spelled two
 * ways: colours compare by canonicalColor. Other values compare as written.
 */
export function tokenValueKey(value: unknown): string {
  const v = value as { type?: unknown; hex?: unknown } | null;
  if (v && v.type === 'color' && typeof v.hex === 'string') return `color:${canonicalColor(v.hex)}`;
  return JSON.stringify(value);
}

// Helper to normalize token name for matching
export function normalizeTokenName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[-_\s.]/g, '');
}

// Helper to compare token values
export function tokensMatch(a: TokenValue, b: TokenValue): boolean {
  if (a.type !== b.type) return false;

  switch (a.type) {
    case 'color':
      return a.hex.toLowerCase() === (b as ColorValue).hex.toLowerCase();
    case 'spacing':
      return a.value === (b as SpacingValue).value && a.unit === (b as SpacingValue).unit;
    case 'typography':
      const bTypo = b as TypographyValue;
      return (
        a.fontFamily === bTypo.fontFamily &&
        a.fontSize === bTypo.fontSize &&
        a.fontWeight === bTypo.fontWeight
      );
    case 'shadow':
      const bShadow = b as ShadowValue;
      return (
        a.x === bShadow.x &&
        a.y === bShadow.y &&
        a.blur === bShadow.blur &&
        a.spread === bShadow.spread &&
        a.color.toLowerCase() === bShadow.color.toLowerCase()
      );
    case 'border':
      const bBorder = b as BorderValue;
      return (
        a.width === bBorder.width &&
        a.style === bBorder.style &&
        a.color.toLowerCase() === bBorder.color.toLowerCase()
      );
    case 'raw':
      return a.value === (b as RawValue).value;
    default:
      return false;
  }
}
