import type { DriftIssue } from "@buoy-design/cli";

export const CHARGE_EVENTS = {
  lightRead: "light-read",
  driftAudit: "drift-audit",
} as const;

export type ChargeEventName =
  (typeof CHARGE_EVENTS)[keyof typeof CHARGE_EVENTS];

export interface ChargeOutcome {
  eventChargeLimitReached: boolean;
  chargedCount: number;
  skipped?: boolean;
}

export interface ActorInput {
  repositoryUrl: string;
  ref?: string;
  subpath?: string;
  config?: Record<string, unknown>;
  tokens?: unknown;
  maxFiles?: number;
  includeFixes?: boolean;
  monitorKey?: string;
  diffMode?: boolean;
}

export interface SerializedDrift {
  id: string;
  type: string;
  severity: string;
  message: string;
  file: string;
  line?: number;
  current?: unknown;
  suggested?: string;
  tokenSuggestions?: string[];
  suggestions?: string[];
}

export interface FixSuggestion {
  driftId: string;
  file: string;
  line?: number;
  current?: unknown;
  suggested: string;
  confidence?: string;
}

export interface HealthSummary {
  score: number | null;
  tier: string;
  suggestions: string[];
}

export interface MonitorDiff {
  monitorKey: string;
  previousCount: number;
  newCount: number;
  resolvedCount: number;
  newDrift: SerializedDrift[];
  resolvedIds: string[];
}

export interface AuditSummary {
  total: number;
  hardcodedValues: number;
  critical: number;
  warning: number;
  info: number;
  fixable: number;
  componentCount: number;
  tokenCount: number;
  health: HealthSummary;
}

export interface RepoAuditResult {
  kind: "repo-audit";
  repositoryUrl: string;
  ref: string | null;
  subpath: string | null;
  scannedAt: string;
  summary: AuditSummary;
  drifts: SerializedDrift[];
  fixes: FixSuggestion[];
  issues: DriftIssue[];
  monitor?: MonitorDiff;
  warnings: string[];
}

export interface SnippetAuditResult {
  kind: "snippet-audit";
  filename: string;
  scannedAt: string;
  summary: {
    total: number;
    warning: number;
    info: number;
    fixable: number;
    tokenCount: number;
  };
  issues: DriftIssue[];
  tokens: Array<{ name: string; category: string; value: string }>;
}

export interface RuleInfo {
  type: string;
  label: string;
  description: string;
  defaultSeverity: string;
  optIn: boolean;
}
