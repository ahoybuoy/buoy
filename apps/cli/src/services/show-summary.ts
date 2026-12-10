/**
 * `buoy show all` on a terminal.
 *
 * The quick start is `npx ahoybuoy show all`, and on Lambgoat it printed
 * 1.3 MB of JSON. Agents and pipes still get the JSON; a person at a
 * terminal gets a short summary of the facts: what the code hardcodes
 * (colors, font sizes, spacing), how much of it a token already covers,
 * where it is concentrated, and which colors are new this week.
 */
import { execFileSync } from "node:child_process";
import { designValueTokens, type DesignToken, type DriftSignal } from "@buoy-design/core";
import {
  committedColorFiles,
  isColorValue,
  newColors,
  normalizeColor,
  valueFindings,
  type ValueFinding,
} from "./check-report.js";
import { describeUnloadedTokenFile, type UnloadedTokenFile } from "../scan/token-reach.js";

export type ValueKind = "color" | "fontSize" | "spacing" | "other";

/** What a hardcoded value sets, from the value and the property or class it came with. */
export function valueKind(finding: Pick<ValueFinding, "label" | "value">): ValueKind {
  if (isColorValue(finding.value)) return "color";
  const label = finding.label.toLowerCase().replace(/^(?:[\w-]+:)+/, ""); // md:hover:p-[4px]
  if (/^font.?size$|^text-\[/.test(label)) return "fontSize";
  if (
    /^spacing$|padding|margin|^gap$|row.?gap|column.?gap|^inset/.test(label) ||
    /^-?(?:p|m)[trblxyse]?-\[|^-?(?:gap|space)(?:-[xy])?-\[/.test(label)
  ) {
    return "spacing";
  }
  return "other";
}

export interface ShowSummaryInput {
  projectName: string;
  configured: boolean;
  componentCount: number;
  frameworks: string[];
  tokens: DesignToken[];
  unloadedTokenFiles?: UnloadedTokenFile[];
  drifts: DriftSignal[];
  health: { score: number | null; tier: string; suggestions: string[] };
  /** Colors no commit from a week ago used (newColorsThisWeek). */
  newThisWeek?: { since: string; colors: string[] } | null;
}

function plural(n: number, word: string, many = `${word}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? word : many}`;
}

function topValues(findings: ValueFinding[], n = 3): string {
  const counts = new Map<string, { shown: string; count: number }>();
  for (const f of findings) {
    const key = isColorValue(f.value) ? normalizeColor(f.value) : f.value;
    const entry = counts.get(key) ?? { shown: f.value, count: 0 };
    entry.count++;
    counts.set(key, entry);
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count) // stable: ties keep the order they first appear in
    .slice(0, n)
    .map((e) => `${e.shown} ×${e.count}`)
    .join(", ");
}

function distinct(findings: ValueFinding[]): number {
  return new Set(findings.map((f) => (isColorValue(f.value) ? normalizeColor(f.value) : f.value))).size;
}

const UNLOADED_SHOWN = 3;

export function formatShowSummary(input: ShowSummaryInput): string[] {
  const findings = valueFindings(input.drifts);
  // Union members that name a choice (`type Status = 'open' | 'closed'`)
  // stay in the scan but are not design tokens.
  const tokenCount = designValueTokens(input.tokens).length;
  const files = new Map<string, number>();
  for (const f of findings) files.set(f.file, (files.get(f.file) ?? 0) + 1);
  const lines: string[] = [];

  const mode = input.configured ? "" : " (zero-config)";
  const frameworks = input.frameworks.length ? ` · ${input.frameworks.join(", ")}` : "";
  lines.push(`${input.projectName}${mode}${frameworks}`);
  const score = input.health.score === null ? "no score yet" : `health ${input.health.score}/100 (${input.health.tier})`;
  lines.push(
    `${plural(input.componentCount, "component")} · ${plural(tokenCount, "token")} · ` +
      `${plural(findings.length, "hardcoded value")} in ${plural(files.size, "file")} · ${score}`,
  );

  if (findings.length > 0) {
    lines.push("");
    const groups: Array<[string, ValueKind]> = [["Colors", "color"], ["Font sizes", "fontSize"], ["Spacing", "spacing"], ["Other", "other"]];
    for (const [title, kind] of groups) {
      const of = findings.filter((f) => valueKind(f) === kind);
      if (of.length === 0) continue;
      const counts = `${plural(of.length, "value")}, ${distinct(of)} distinct`;
      lines.push(`${title.padEnd(11)} ${counts.padEnd(26)} ${topValues(of)}`);
    }

    const covered = findings.filter((f) => f.token).length;
    lines.push("");
    lines.push(
      covered > 0
        ? `${covered.toLocaleString("en-US")} of the ${plural(findings.length, "hardcoded value")} already ${covered === 1 ? "has" : "have"} a token with the exact value.`
        : tokenCount > 0
          ? "No hardcoded value matches a token exactly."
          : "No design tokens found.",
    );
  }
  // A theme folder can hold dozens; the summary names a few and counts the rest.
  const unloaded = input.unloadedTokenFiles ?? [];
  for (const file of unloaded.slice(0, UNLOADED_SHOWN)) {
    lines.push(`! ${describeUnloadedTokenFile(file)}`);
  }
  if (unloaded.length > UNLOADED_SHOWN) {
    lines.push(`! ${unloaded.length - UNLOADED_SHOWN} more token files nothing uses (buoy show all --json lists them)`);
  }

  if (files.size > 0) {
    lines.push("");
    lines.push("Most hardcoded values");
    const top = [...files.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
    const width = Math.min(60, Math.max(...top.map(([file]) => file.length)));
    for (const [file, count] of top) lines.push(`  ${file.padEnd(width)}  ${count}`);
  }

  const fresh = input.newThisWeek;
  if (fresh && fresh.colors.length > 0) {
    lines.push("");
    lines.push(
      // Compared with one snapshot, the last commit before that date: a
      // colour removed before then and brought back counts as new.
      `New this week: ${plural(fresh.colors.length, "color")} not in the last commit before ${fresh.since}: ${fresh.colors.slice(0, 8).join(", ")}` +
        (fresh.colors.length > 8 ? ` and ${fresh.colors.length - 8} more` : ""),
    );
  }

  const suggestion = input.health.suggestions[0];
  if (suggestion) {
    lines.push("");
    lines.push(`Next: ${suggestion}`);
  }
  lines.push("");
  lines.push("Full data for agents and scripts: buoy show all --json");
  return lines;
}

/**
 * Hardcoded colors in the code now that the code did not use `days` ago:
 * compared with the last commit before the start of that day (UTC), the
 * date `since` names, not with every older commit. Null when there is no
 * git history that old (a new repo is all new).
 */
export function newColorsThisWeek(
  projectRoot: string,
  drifts: DriftSignal[],
  days = 7,
  now: Date = new Date(),
): { since: string; colors: string[] } | null {
  // The start of the day, so "before <date>" means what it says.
  const since = new Date(new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10));
  let ref = "";
  try {
    // --before keeps a commit made at the cut itself; one second earlier
    // leaves a commit at 00:00:00 on that date out.
    const cut = new Date(since.getTime() - 1000).toISOString();
    ref = execFileSync("git", ["rev-list", "-1", `--before=${cut}`, "HEAD"], {
      cwd: projectRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
  if (!ref) return null;
  const then = committedColorFiles(projectRoot, ref);
  if (!then) return null;
  return { since: since.toISOString().slice(0, 10), colors: newColors(valueFindings(drifts), then) };
}
