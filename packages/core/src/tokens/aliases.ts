/**
 * Resolve DTCG / Tokens Studio aliases (`{color.green.6}`) to the value of
 * the referenced token, including chains. Semantic tokens that only store
 * the alias otherwise never match a hardcoded hex, so suggestions fall
 * through to the primitive.
 */
import type { DesignToken, TokenValue } from "../models/token.js";

const ALIAS = /^\{([^}]+)\}$/;

function aliasTarget(token: DesignToken): string | null {
  const raw = rawText(token.value);
  if (!raw) return null;
  const m = ALIAS.exec(raw.trim());
  return m ? m[1]! : null;
}

function rawText(value: TokenValue): string | null {
  switch (value.type) {
    case "color":
      return value.hex;
    case "raw":
      return String(value.value);
    case "spacing":
      return `${value.value}${value.unit}`;
    default:
      return null;
  }
}

/** Tokens with aliases resolved. Unresolved aliases are left as written. */
export function resolveTokenAliases<T extends DesignToken>(tokens: T[]): T[] {
  const byName = new Map<string, T[]>();
  for (const token of tokens) {
    const list = byName.get(token.name) ?? [];
    list.push(token);
    byName.set(token.name, list);
  }

  const resolving = new Set<string>();
  const resolved = new Map<string, T>();

  const resolveOne = (token: T): T => {
    const cached = resolved.get(token.id);
    if (cached) return cached;
    const targetName = aliasTarget(token);
    if (!targetName) {
      resolved.set(token.id, token);
      return token;
    }
    if (resolving.has(token.id)) {
      resolved.set(token.id, token);
      return token;
    }
    resolving.add(token.id);
    const target = aliasTargetToken(token, targetName, byName);
    if (!target) {
      resolving.delete(token.id);
      resolved.set(token.id, token);
      return token;
    }
    const resolvedTarget = resolveOne(target);
    resolving.delete(token.id);
    // A chain that never reaches a literal stays as written, including cycles.
    if (aliasTarget(resolvedTarget)) {
      resolved.set(token.id, token);
      return token;
    }
    const next = {
      ...token,
      value: resolvedTarget.value,
      aliases: [...new Set([...(token.aliases ?? []), targetName, ...(resolvedTarget.aliases ?? [])])],
    };
    resolved.set(token.id, next);
    return next;
  };

  return tokens.map(resolveOne);
}

function sourcePath(token: DesignToken): string {
  return "path" in token.source ? token.source.path : "";
}

/** JSON names are file-scoped. Prefer the alias token's own file, and use another file only when that target is unique. */
function aliasTargetToken<T extends DesignToken>(token: T, targetName: string, byName: Map<string, T[]>): T | undefined {
  const candidates = byName.get(targetName) ?? [];
  const local = candidates.filter((candidate) => sourcePath(candidate) === sourcePath(token));
  if (local.length === 1) return local[0];
  if (local.length > 1) return undefined;
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** Primitive palette steps (`color.green.6`, `--cds-color-green-6`, `--acme-color-green-6`), not semantic roles. */
export function isPrimitiveTokenName(name: string): boolean {
  const n = name.replace(/^--/, "").toLowerCase();
  if (/^(color|palette)([.-]|$)/.test(n)) return true;
  // Only CSS variables carry an arbitrary prefix (`--acme-color-green-6`).
  // A semantic path may contain a `color` segment: `feedback.color.success`.
  return name.startsWith("--") && /(?:^|[.-])(color|palette)[.-]/.test(n);
}

/**
 * Lower is a better suggestion: semantic aliases first, then non-deprecated
 * names, then primitives. Alphabetical order is the last tiebreaker.
 */
export function compareTokenPreference(a: DesignToken, b: DesignToken): number {
  const rank = (t: DesignToken): number => {
    let n = 0;
    // Generated CSS-variable twins copy the source name into `aliases`. That
    // is not a semantic alias, so the twin does not get the alias bonus.
    if ((t.aliases?.length ?? 0) > 0 && !t.metadata?.generatedCssVariable) n -= 2;
    if (isPrimitiveTokenName(t.name)) n += 2;
    if (t.metadata?.deprecated) n += 1;
    if (t.name.startsWith("--")) n += 0.25;
    return n;
  };
  const diff = rank(a) - rank(b);
  return diff !== 0 ? diff : a.name.localeCompare(b.name);
}

/** CSS custom property for a token path: `color.blue.6` -> `--color-blue-6`. */
export function tokenCssVariable(name: string): string {
  if (name.startsWith("--")) return name;
  if (name.startsWith("$")) return name;
  return `--${name.replace(/\./g, "-")}`;
}
