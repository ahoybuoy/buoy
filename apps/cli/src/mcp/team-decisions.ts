/**
 * The team's design decisions, for the file an agent is about to edit.
 *
 * Two sources: rules committed in `.buoy.yaml` (drift.ignore / enforce /
 * promote, with their reasons), and, when the CLI is logged in, the values
 * the team declined on pull requests (Buoy Cloud's remembered dismissals,
 * e.g. a deliberate 12.5px). An agent that knows these before it writes
 * neither "fixes" a deliberate value nor reintroduces a banned one.
 *
 * A decision names the day it was made only when a date is stored: optional
 * `date` on a .buoy.yaml rule, or optional `date` on a cloud decision.
 * `.buoy/ignore.json` records `createdAt` for a different list (fingerprints
 * of drift the team baselined). Those timestamps are not these decisions.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { minimatch } from "minimatch";
import type { BuoyConfig } from "../config/schema.js";
import { getApiEndpoint, getApiToken } from "../cloud/config.js";

const run = promisify(execFile);
const CLOUD_TIMEOUT_MS = 2_000;

export interface TeamDecisions {
  /** Values the team decided to keep: do not replace them. */
  leaveAlone: string[];
  /** Values or patterns the team always wants flagged: never write them. */
  alwaysFlag: string[];
  /** Where the decisions came from, or why the cloud part is missing. */
  sources: string[];
}

type Rule = { type?: string; file?: string; component?: string; token?: string; value?: string; reason?: string; date?: string };

/** One line an agent will read, plus the stored instant when there is one. */
export interface DecisionLine {
  text: string;
  /** Epoch milliseconds. Set only when a parseable date was stored. */
  at?: number;
}

const DECISION_CAP = 20;

const MONTH_NUMBERS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

/** `Date.parse("2026-02-30")` rolls forward to March. A day that never existed is not a date. */
function realCalendarDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** "February 30, 2026" has a calendar day `Date.parse` will not reject on its own. */
function namedCalendarDay(value: string): { year: number; month: number; day: number } | undefined {
  const named = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(value);
  if (!named) return undefined;
  const month = MONTH_NUMBERS[named[1]!.toLowerCase()];
  if (!month) return undefined;
  return { year: Number(named[3]), month, day: Number(named[2]) };
}

/**
 * A calendar day from a stored date string. Empty, unparseable, and impossible
 * values (30 February) are not dates: callers leave the line unchanged and do
 * not sort on them.
 */
function storedDate(value: unknown): { label: string; at: number } | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const leading = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/.exec(trimmed);
  if (leading && !realCalendarDay(Number(leading[1]), Number(leading[2]), Number(leading[3]))) return undefined;
  const named = namedCalendarDay(trimmed);
  if (named && !realCalendarDay(named.year, named.month, named.day)) return undefined;
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  const label = leading ? `${leading[1]}-${leading[2]}-${leading[3]}` : new Date(at).toISOString().slice(0, 10);
  return { label, at };
}

function stamp(body: string, date: unknown, tail: string): DecisionLine {
  const stored = storedDate(date);
  if (!stored) return { text: `${body}${tail}` };
  return { text: `${body} (decided ${stored.label})${tail}`, at: stored.at };
}

function describe(rule: Rule): DecisionLine {
  const what = [rule.value && `${rule.value}`, rule.type && `type ${rule.type}`, rule.token && `token ${rule.token}`, rule.component && `component ${rule.component}`]
    .filter(Boolean).join(", ") || "all drift";
  const where = rule.file ? ` in ${rule.file}` : "";
  return stamp(`${what}${where}`, rule.date, rule.reason ? `: ${rule.reason}` : "");
}

function asLine(item: string | DecisionLine): DecisionLine {
  return typeof item === "string" ? { text: item } : item;
}

/**
 * At most `DECISION_CAP` lines. With no stored dates, or when everything fits,
 * order is unchanged. When the list is longer and some lines have dates, the
 * newest dated lines take the slots first; undated lines keep their order
 * and fill what remains.
 */
function capDecisions(lines: DecisionLine[], dedupe: boolean): string[] {
  const unique: DecisionLine[] = [];
  if (dedupe) {
    const indexByText = new Map<string, number>();
    for (const line of lines) {
      const index = indexByText.get(line.text);
      if (index === undefined) {
        indexByText.set(line.text, unique.length);
        unique.push(line);
        continue;
      }
      // Same rendered line, later stored instant: keep the first position, rank by the newer time.
      const kept = unique[index]!;
      if (line.at !== undefined && (kept.at === undefined || line.at > kept.at)) unique[index] = { text: kept.text, at: line.at };
    }
  } else {
    unique.push(...lines);
  }
  const dated = unique.filter((line) => line.at !== undefined);
  const ordered = unique.length > DECISION_CAP && dated.length > 0
    ? [...dated].sort((a, b) => b.at! - a.at!).concat(unique.filter((line) => line.at === undefined))
    : unique;
  return ordered.slice(0, DECISION_CAP).map((line) => line.text);
}

function applies(rule: Rule, file: string): boolean {
  return !rule.file || minimatch(file, rule.file, { dot: true }) || file === rule.file;
}

/** Rules committed in .buoy.yaml that apply to this file. */
export function configDecisions(config: BuoyConfig, file: string): { leaveAlone: DecisionLine[]; alwaysFlag: DecisionLine[] } {
  const drift = config.drift ?? ({} as BuoyConfig["drift"]);
  return {
    leaveAlone: (drift?.ignore ?? []).filter((r) => applies(r, file)).map(describe),
    alwaysFlag: [...(drift?.enforce ?? []), ...(drift?.promote ?? [])].filter((r) => applies(r, file)).map(describe),
  };
}

/** `git@github.com:o/r.git` or `https://github.com/o/r` → `o/r`. */
export function parseGitHubRepo(remote: string): string | null {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

async function originRepo(projectRoot: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["remote", "get-url", "origin"], { cwd: projectRoot, timeout: 1_000 });
    return parseGitHubRepo(stdout);
  } catch {
    return null;
  }
}

export interface CloudDecisions {
  file: Array<{ value: string; reason: string; source: string; date?: string }>;
  recurring: Array<{ value: string; files: number; reason: string; date?: string }>;
}

/** Decisions from Buoy Cloud, or a short reason why there are none. */
export async function fetchCloudDecisions(
  projectRoot: string,
  file: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudDecisions | { unavailable: string }> {
  const token = getApiToken();
  if (!token) return { unavailable: "not logged in (run `buoy ahoy login` to include decisions from PR reviews)" };
  const repo = await originRepo(projectRoot);
  if (!repo) return { unavailable: "no GitHub origin remote" };
  const url = `${getApiEndpoint()}/api/v1/decisions?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}`;
  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    });
    if (res.status === 404) return { unavailable: `${repo} is not on Buoy Cloud in this account` };
    if (!res.ok) return { unavailable: `Buoy Cloud returned ${res.status}` };
    const body = (await res.json()) as CloudDecisions;
    return { file: body.file ?? [], recurring: body.recurring ?? [] };
  } catch {
    return { unavailable: "Buoy Cloud did not answer in time" };
  }
}

function cloudFileLine(d: CloudDecisions["file"][number]): DecisionLine {
  return stamp(`${d.value} in this file`, d.date, `: ${d.reason}`);
}

function cloudRecurringLine(d: CloudDecisions["recurring"][number]): DecisionLine {
  const stored = storedDate(d.date);
  const where = stored
    ? `(kept in ${d.files} files, decided ${stored.label})`
    : `(kept in ${d.files} files)`;
  return stored
    ? { text: `${d.value} ${where}: ${d.reason}`, at: stored.at }
    : { text: `${d.value} ${where}: ${d.reason}` };
}

export function mergeDecisions(
  local: { leaveAlone: Array<string | DecisionLine>; alwaysFlag: Array<string | DecisionLine> },
  cloud: CloudDecisions | { unavailable: string },
): TeamDecisions {
  const sources = [".buoy.yaml"];
  const leaveAlone = local.leaveAlone.map(asLine);
  if ("unavailable" in cloud) {
    sources.push(`PR reviews: ${cloud.unavailable}`);
  } else {
    sources.push("PR reviews (Buoy Cloud)");
    for (const d of cloud.file) leaveAlone.push(cloudFileLine(d));
    for (const d of cloud.recurring) leaveAlone.push(cloudRecurringLine(d));
  }
  return { leaveAlone: capDecisions(leaveAlone, true), alwaysFlag: capDecisions(local.alwaysFlag.map(asLine), false), sources };
}
