/**
 * What `buoy drift check` prints in text mode.
 *
 * It used to print "+ Check passed (1 drift below threshold)" for a staged
 * stylesheet holding 62 hardcoded values, and "Run `buoy show drift` for
 * details" when it failed. Now it prints each value on its line, with the
 * token that already holds it, and leads with the fact a reviewer cares
 * about most: the colours this change brings that the codebase has never
 * used.
 */
import { execFileSync } from "node:child_process";
import type { DesignToken, DriftSignal, Severity } from "@buoy-design/core";
import { isVendoredPath } from "@buoy-design/core";
import { parseAffectedEntry } from "./snapshot.js";
import { describeUnloadedTokenFile, tokenSourcePath, type UnloadedTokenFile } from "../scan/token-reach.js";

/** One hardcoded value on one line. */
export interface ValueFinding {
  file: string;
  line?: number;
  /** "colour", "font size", "backgroundColor", or the Tailwind class as written. */
  label: string;
  value: string;
  /** The token that already holds this exact value, as the finding named it. */
  token?: string;
  severity: Severity;
}

const COLOR = /^(#[0-9a-f]{3,8}|(?:rgba?|hsla?)\([^)]*\))$/i;

export function isColorValue(value: string): boolean {
  return COLOR.test(value.trim());
}

/** #FFF, #ffffff and #ffffffff are one colour; rgba( 0, 0, 0, .5 ) and rgba(0,0,0,.5) too. */
export function normalizeColor(value: string): string {
  const v = value.trim().toLowerCase();
  if (!v.startsWith("#")) return v.replace(/\s+/g, "");
  let hex = v.slice(1);
  if (hex.length === 3 || hex.length === 4) hex = [...hex].map((c) => c + c).join("");
  if (hex.length === 8 && hex.endsWith("ff")) hex = hex.slice(0, 6);
  return `#${hex}`;
}

function driftFile(drift: DriftSignal): string {
  const location = drift.source.location ?? "";
  return location.replace(/:\d+(?::\d+)?$/, "") || drift.source.entityName;
}

/**
 * "16px → var(--space-md)" and "pt-[4px] → pt-1 (same size; …)" by what was
 * written. These lists are keyed by value alone, so a value given two
 * different tokens (a 16px font size and a 16px padding) gets neither.
 */
function exactTokens(drift: DriftSignal): Map<string, string> {
  const map = new Map<string, string | null>();
  for (const s of drift.details?.tokenSuggestions ?? []) {
    const [from, to] = s.split(" → ");
    if (!from || !to) continue;
    const key = from.trim();
    const token = to.replace(/\s+\(.*\)$/, "").trim();
    map.set(key, map.has(key) && map.get(key) !== token ? null : token);
  }
  return new Map([...map].filter((e): e is [string, string] => e[1] !== null));
}

/** The values one drift names, each on its line. */
function driftValues(drift: DriftSignal): ValueFinding[] {
  const file = driftFile(drift);
  // Findings that carry each value with its own token: stylesheets, components.
  if (drift.details?.values?.length) {
    return drift.details.values.map((v) => ({ file, line: v.line, label: v.property, value: v.value, token: v.token, severity: drift.severity }));
  }
  const tokens = exactTokens(drift);
  const rows: ValueFinding[] = [];
  for (const entry of drift.details?.affectedFiles ?? []) {
    const parsed = parseAffectedEntry(entry);
    if (!parsed) continue;
    const written = entry.replace(/\s*\([^()]*\)\s*$/, "").trim();
    const tailwind = /\[[^\]]+\]$/.test(written) && !written.includes(": ");
    rows.push({
      file,
      line: parsed.line,
      label: tailwind ? written : parsed.property ?? "",
      value: parsed.value,
      // Only a suggestion keyed by what was written ("pt-[4px] → pt-1"). A
      // value alone ("16px → token") may be another property's token.
      token: tokens.get(written),
      severity: drift.severity,
    });
  }
  if (rows.length > 0) return rows;
  // Nothing listable: still one row, so every value counted is a value shown.
  const line = /:(\d+)(?::\d+)?$/.exec(drift.source.location ?? "")?.[1];
  return [{ file, ...(line ? { line: Number(line) } : {}), label: "", value: drift.message, severity: drift.severity }];
}

const RANK: Record<Severity, number> = { critical: 2, warning: 1, info: 0 };

/**
 * Every hardcoded value the drifts name, one per occurrence, in file and
 * line order. Two checks can name the same writes of one component (its
 * colours, and the token-utility check): they are listed once, as many as
 * the check that saw the most, at the higher severity, with the token
 * either names. A check is known by its finding's id: the utility check
 * makes one finding per write, all with one id, so identical writes on one
 * line add up within it. Two components on one line are two sets of writes.
 */
export function valueFindings(drifts: DriftSignal[]): ValueFinding[] {
  // value on a line, per component -> finding id -> the rows it names there
  const seen = new Map<string, Map<string, ValueFinding[]>>();
  const unlocated: ValueFinding[] = [];
  for (const drift of drifts) {
    if (drift.type !== "hardcoded-value") continue;
    for (const row of driftValues(drift)) {
      if (row.line === undefined) {
        unlocated.push(row);
        continue;
      }
      const key = JSON.stringify([drift.source.entityId, row.file, row.line, row.label, row.value]);
      const checks = seen.get(key) ?? new Map<string, ValueFinding[]>();
      checks.set(drift.id, [...(checks.get(drift.id) ?? []), row]);
      seen.set(key, checks);
    }
  }
  const rows: ValueFinding[] = [];
  for (const checks of seen.values()) {
    const found = [...checks.values()];
    const all = found.flat();
    const most = found.reduce((a, b) => (b.length > a.length ? b : a));
    const severity = all.reduce((s, r) => (RANK[r.severity] > RANK[s] ? r.severity : s), all[0]!.severity);
    const token = all.find((r) => r.token)?.token;
    rows.push(...most.map((r) => ({ ...r, severity, ...(token && !r.token ? { token } : {}) })));
  }
  return [...rows, ...unlocated].sort((a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
}

/**
 * Counts by severity, one per value the report lists (a stylesheet finding
 * holding 62 values counts 62), and one per other finding.
 */
export function countBySeverity(drifts: DriftSignal[]): Record<Severity, number> & { total: number } {
  const counts = { critical: 0, warning: 0, info: 0, total: 0 };
  const add = (severity: Severity) => {
    counts[severity]++;
    counts.total++;
  };
  for (const f of valueFindings(drifts)) add(f.severity);
  for (const drift of drifts) if (drift.type !== "hardcoded-value") add(drift.severity);
  return counts;
}

const DOCS = ["md", "mdx", "markdown", "txt", "rst", "adoc"].map((ext) => `:(exclude,glob)**/*.${ext}`);

/**
 * The colours the committed code (HEAD, or another commit) already uses,
 * each with the files that use it. Vendored libraries, minified bundles and
 * docs do not count. Null outside a git repository or before the first commit.
 */
export function committedColorFiles(projectRoot: string, ref = "HEAD"): Map<string, Set<string>> | null {
  let out = "";
  try {
    out = execFileSync(
      "git",
      // POSIX ERE has no \b; a longer run of hex digits is cut to 8 below.
      ["grep", "-I", "-o", "-E", "#[0-9a-fA-F]{3,8}|(rgba?|hsla?)\\([^)]*\\)", ref, "--", ".", ...DOCS],
      { cwd: projectRoot, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch (err) {
    // git grep exits 1 when nothing matches; anything else means no usable HEAD.
    if ((err as { status?: number }).status !== 1) return null;
  }
  const colors = new Map<string, Set<string>>();
  for (const row of out.split("\n")) {
    if (!row.startsWith(`${ref}:`)) continue;
    const m = /^(.*):(#[0-9a-fA-F]+|(?:rgba?|hsla?)\(.*)$/.exec(row.slice(ref.length + 1));
    if (!m) continue;
    const [, path, color] = m as unknown as [string, string, string];
    if (isVendoredPath(path)) continue;
    if (color.startsWith("#") && ![4, 5, 7, 9].includes(color.length)) continue;
    const key = normalizeColor(color);
    colors.set(key, (colors.get(key) ?? new Set()).add(path));
  }
  return colors;
}

export interface CheckReportInput {
  drifts: DriftSignal[];
  /** Tokens the check used, to say when a suggested token lives only in a file nothing loads. */
  tokens?: DesignToken[];
  unloadedTokenFiles?: UnloadedTokenFile[];
  /** Colours the committed code uses (committedColorFiles); set for --staged and path checks. */
  committedColors?: Map<string, Set<string>> | null;
  /**
   * "change": staged changes, compared with everything committed.
   * "path": a file or folder, compared with every other committed file.
   */
  scope?: "change" | "path";
  /** Most value lines to print. */
  limit?: number;
  /** How to get every value, for the "… and N more" line. */
  moreHint?: string;
}

/** Colours the findings bring that the committed code never uses, in the order they appear. */
export function newColors(findings: ValueFinding[], committed: Map<string, Set<string>>): string[] {
  const seen = new Map<string, string>();
  for (const f of findings) {
    if (!isColorValue(f.value)) continue;
    const key = normalizeColor(f.value);
    if (!committed.has(key) && !seen.has(key)) seen.set(key, f.value);
  }
  return [...seen.values()];
}

/** Token names whose only definitions are in stylesheets nothing loads, with that file. */
function unloadedOnlyTokens(tokens: DesignToken[], unloaded: UnloadedTokenFile[]): Map<string, string> {
  const unloadedPaths = new Set(unloaded.map((f) => f.path));
  const files = new Map<string, Set<string>>();
  for (const token of tokens) {
    const paths = [tokenSourcePath(token), ...(token.metadata?.alsoDefinedIn ?? [])].filter((p): p is string => !!p);
    for (const p of paths) files.set(token.name, (files.get(token.name) ?? new Set()).add(p.replace(/\\/g, "/")));
  }
  const only = new Map<string, string>();
  for (const [name, paths] of files) {
    if ([...paths].every((p) => unloadedPaths.has(p))) only.set(name, [...paths][0]!);
  }
  return only;
}

function tokenName(ref: string): string {
  return /^var\(\s*(--[\w-]+)/.exec(ref)?.[1] ?? ref;
}

/** The finding lines: lead fact, values by file and line, other findings. */
export function formatCheckReport(input: CheckReportInput): string[] {
  const { drifts, limit = 30, moreHint = "--json lists every value" } = input;
  const findings = valueFindings(drifts);
  const others = drifts.filter((d) => d.type !== "hardcoded-value");
  const lines: string[] = [];

  const committed = input.committedColors ?? null;
  const fresh = committed ? newColors(findings, committed) : [];
  const freshKeys = new Set(fresh.map(normalizeColor));
  const pathScope = input.scope === "path";
  if (fresh.length > 0) {
    const n = `${fresh.length} color${fresh.length === 1 ? "" : "s"}`;
    lines.push(pathScope
      ? `Uses ${n} no other file in this codebase uses: ${fresh.join(", ")}`
      : `Adds ${n} this codebase has never used: ${fresh.join(", ")}`);
    lines.push("");
  }

  const unloadedOnly = unloadedOnlyTokens(input.tokens ?? [], input.unloadedTokenFiles ?? []);
  const shown = findings.slice(0, limit);
  const labelWidth = Math.min(24, Math.max(0, ...shown.map((f) => f.label.length)));
  const valueWidth = Math.min(28, Math.max(0, ...shown.map((f) => f.value.length)));
  const lineWidth = Math.max(0, ...shown.map((f) => String(f.line ?? "").length));
  let currentFile: string | null = null;
  for (const f of shown) {
    if (f.file !== currentFile) {
      if (currentFile !== null) lines.push("");
      lines.push(f.file);
      currentFile = f.file;
    }
    let note = "";
    if (f.token) {
      note = `→ ${f.token}${unloadedOnly.has(tokenName(f.token)) ? " *" : ""}`;
    } else if (committed && isColorValue(f.value)) {
      const key = normalizeColor(f.value);
      if (freshKeys.has(key)) note = pathScope ? "only here" : "new to this codebase";
      else {
        const elsewhere = [...(committed.get(key) ?? [])].filter((p) => p !== f.file).length;
        if (elsewhere > 0) note = `also in ${elsewhere} file${elsewhere === 1 ? "" : "s"}`;
      }
    }
    // Stylesheet findings say "colour"; the rest of Buoy's output says "color".
    const label = f.label === f.value ? "" : f.label === "colour" ? "color" : f.label;
    lines.push(
      `  ${String(f.line ?? "").padStart(lineWidth)}  ${label.padEnd(labelWidth)}  ${note ? f.value.padEnd(valueWidth) : f.value}${note ? `  ${note}` : ""}`.trimEnd(),
    );
  }
  if (findings.length > shown.length) {
    lines.push(`  … and ${findings.length - shown.length} more (${moreHint})`);
  }

  if (others.length > 0) {
    if (lines.length > 0) lines.push("");
    for (const drift of others.slice(0, 10)) {
      const sev = drift.severity === "critical" ? "!" : drift.severity === "warning" ? "~" : "i";
      const loc = drift.source.location ? ` (${drift.source.location})` : "";
      lines.push(`[${sev}] ${drift.source.entityName}: ${drift.message}${loc}`);
    }
    if (others.length > 10) lines.push(`  … and ${others.length - 10} more`);
  }

  const notes = (input.unloadedTokenFiles ?? []).filter((file) =>
    findings.some((f) => f.token && unloadedOnly.get(tokenName(f.token)) === file.path),
  );
  if (notes.length > 0) {
    lines.push("");
    for (const file of notes) {
      lines.push(`* ${describeUnloadedTokenFile(file)}. Its var()s resolve to nothing until a page loads it.`);
    }
  }
  return lines;
}
