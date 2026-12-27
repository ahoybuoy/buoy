/**
 * Programmatic surface for hosts that reuse Buoy's scan and drift engine
 * (the Apify Actor, other Node services) without going through the CLI.
 *
 * Everything here is the same pipeline `buoy show drift` and `buoy mcp serve`
 * already run. Hosts must not execute untrusted `buoy.config.js` files; load
 * YAML/JSON config themselves and pass a validated BuoyConfig in.
 */
export {
  DriftAnalysisService,
  calculateDriftSummary,
  OPT_IN_DRIFT_TYPES,
} from "./services/drift-analysis.js";
export type {
  DriftAnalysisOptions,
  DriftAnalysisResult,
} from "./services/drift-analysis.js";
export { ScanOrchestrator } from "./scan/orchestrator.js";
export { buildAutoConfig } from "./config/auto-detect.js";
export { BuoyConfigSchema, type BuoyConfig } from "./config/schema.js";
export { driftHealthCounts } from "./services/health-metrics.js";
export {
  checkFiles,
  extractFileSignals,
  issuesFromSignals,
  applyFileIgnoreRules,
  type FileIssue,
} from "./mcp/file-check.js";
export {
  findTokensByValue,
  summarizeToken,
  toIssue,
  type DriftIssue,
  type TokenSummary,
} from "./mcp/project.js";
