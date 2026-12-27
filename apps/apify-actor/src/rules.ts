import {
  DRIFT_TYPE_DESCRIPTIONS,
  DRIFT_TYPE_LABELS,
  DriftTypeSchema,
  getDefaultSeverity,
} from "@buoy-design/core";
import { OPT_IN_DRIFT_TYPES } from "@buoy-design/cli";
import type { RuleInfo } from "./types.js";

export function listDriftRules(): RuleInfo[] {
  return DriftTypeSchema.options.map((type) => ({
    type,
    label: DRIFT_TYPE_LABELS[type],
    description: DRIFT_TYPE_DESCRIPTIONS[type],
    defaultSeverity: getDefaultSeverity(type),
    optIn: OPT_IN_DRIFT_TYPES.has(type),
  }));
}

export function actorInfo() {
  return {
    name: "Buoy Design Drift Auditor",
    product: "https://buoy.design",
    description:
      "Audits a public GitHub repository or a UI snippet with Buoy's design-system drift engine: hardcoded values, token compliance, and fix suggestions.",
    modes: ["actor-input", "standby-mcp"],
    mcpPath: "/mcp",
    tools: [
      "audit_github_repo",
      "audit_code_snippet",
      "list_drift_rules",
      "suggest_token_for_value",
    ],
    safety: [
      "HTTPS github.com clones only",
      "shallow clone (--depth 1)",
      "no npm install of the target repository",
      "no execution of buoy.config.js / .mjs / .ts",
    ],
  };
}
