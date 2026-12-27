import type { DriftSignal } from "@buoy-design/core";
import { toIssue, type DriftIssue } from "@buoy-design/cli";
import type { FixSuggestion, SerializedDrift } from "./types.js";

export function serializeDrift(drift: DriftSignal): SerializedDrift {
  const issue = toIssue(drift);
  const [file, lineStr] = (drift.source.location || "").split(":");
  const line = issue.line ?? (lineStr ? parseInt(lineStr, 10) : undefined);
  return {
    id: drift.id,
    type: drift.type,
    severity: drift.severity,
    message: drift.message,
    file: issue.file || file || drift.source.entityName,
    ...(line && Number.isFinite(line) ? { line } : {}),
    ...(issue.current !== undefined ? { current: issue.current } : {}),
    ...(issue.suggested ? { suggested: issue.suggested } : {}),
    ...(issue.tokenSuggestions?.length
      ? { tokenSuggestions: issue.tokenSuggestions }
      : {}),
    ...(drift.details?.suggestions?.length
      ? { suggestions: drift.details.suggestions }
      : {}),
  };
}

export function driftFingerprint(drift: SerializedDrift): string {
  return [
    drift.type,
    drift.file,
    drift.line ?? "",
    String(drift.current ?? ""),
    drift.message,
  ].join("|");
}

export function fixesFromDrifts(drifts: SerializedDrift[]): FixSuggestion[] {
  const fixes: FixSuggestion[] = [];
  for (const drift of drifts) {
    const suggested =
      drift.suggested ?? drift.tokenSuggestions?.[0] ?? drift.suggestions?.[0];
    if (!suggested) continue;
    fixes.push({
      driftId: drift.id,
      file: drift.file,
      ...(drift.line ? { line: drift.line } : {}),
      ...(drift.current !== undefined ? { current: drift.current } : {}),
      suggested,
    });
  }
  return fixes;
}

export function issuesFromDrifts(drifts: DriftSignal[]): DriftIssue[] {
  return drifts.map(toIssue);
}
