// apps/cli/src/commands/check.ts
import { stagedChangedLines } from "../services/changed-lines.js";
import { formatNotedLine, summarizeNoted } from "../services/intent-judge.js";
import { Command } from "commander";
import { existsSync, readFileSync, statSync } from "node:fs";
import { minimatch } from "minimatch";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { loadConfig, getConfigPath } from "../config/loader.js";
import { buildAutoConfig } from "../config/auto-detect.js";
import type { BuoyConfig } from "../config/schema.js";
import type { DriftSignal, Severity, DesignToken, Component } from "@buoy-design/core";
import { execSync } from "node:child_process";
import {
  DriftAnalysisService,
  hasDriftsAboveThreshold,
  calculateDriftSummary,
  configuredExcludes,
} from "../services/drift-analysis.js";
import {
  classifyCheckInput,
  runSingleSourceOrRemoteCheck,
  singleSourceReads,
  SINGLE_SOURCE_TYPES,
} from "../services/remote-check.js";
import { askForConsent, sendFirstRunOnce, sendTelemetry } from '../telemetry/index.js';
import { formatUpgradeHint } from "../utils/upgrade-hints.js";
import { generatePRCommentPreview } from "../output/pr-comment-preview.js";
import {
  isLoggedIn,
  submitScanReport,
  getGitMetadata,
  type ScanReportInput,
} from "../cloud/index.js";
import { ScanOrchestrator } from "../scan/orchestrator.js";
import { committedColorFiles, countBySeverity, formatCheckReport } from "../services/check-report.js";
import { isCheckedStylesheet } from "../services/stylesheet-drift.js";
import { calculateHealthScorePillar, designValueTokens } from "@buoy-design/core";
import { gatherHealthMetrics } from "./show.js";

/**
 * process.exit() right after a large console.log truncates piped stdout at
 * the pipe buffer (64 KiB on macOS), so `buoy drift check --json | jq` got
 * cut off on any real repo. Wait for stdout to drain before exiting.
 */
export function flushAndExit(code: number): never {
  process.stdout.write("", () => process.exit(code));
  // Keep the calling code's control flow: nothing after this should run.
  return new Promise(() => {}) as never;
}

export type OutputFormat = "text" | "json" | "ai-feedback";

/**
 * Generate a copy-paste ready diff snippet for a drift fix
 */
function generateFixSnippet(
  file: string,
  line: number | undefined,
  oldValue: string | undefined,
  newValue: string,
): string {
  const location = line ? `${file}:${line}` : file;
  const lines = [`// ${location}`];
  if (oldValue) {
    lines.push(`- ${oldValue}`);
  }
  lines.push(`+ ${newValue}`);
  return lines.join("\n");
}

/**
 * Format drift signals as AI-friendly JSON feedback
 */
export function formatAiFeedback(
  drifts: DriftSignal[],
  exitCode: number,
  summary: { critical: number; warning: number; info: number; total: number; hardcodedValues?: number },
): string {
  const issues = drifts.map((drift) => {
    const location = drift.source.location || "";
    const [file, lineStr, colStr] = location.split(":");

    // Extract fix suggestion from details if available
    const suggestions = drift.details?.suggestions as string[] | undefined;
    const firstSuggestion = suggestions?.[0];
    const oldValue = drift.details?.actual as string | undefined;
    const fix = firstSuggestion
      ? {
          type: "replace" as const,
          old: oldValue,
          new: firstSuggestion,
          snippet: generateFixSnippet(
            file || drift.source.entityName,
            lineStr ? parseInt(lineStr, 10) : undefined,
            oldValue,
            firstSuggestion,
          ),
        }
      : undefined;

    return {
      file: file || drift.source.entityName,
      line: lineStr ? parseInt(lineStr, 10) : undefined,
      column: colStr ? parseInt(colStr, 10) : undefined,
      type: drift.type,
      severity: drift.severity,
      message: drift.message,
      entity: drift.source.entityName,
      current: drift.details?.actual,
      suggested: firstSuggestion || drift.details?.expected,
      fix,
    };
  });

  const output = {
    passed: exitCode === 0,
    issues,
    summary: {
      total: summary.total,
      ...(summary.hardcodedValues !== undefined ? { hardcodedValues: summary.hardcodedValues } : {}),
      critical: summary.critical,
      warning: summary.warning,
      info: summary.info,
      fixable: issues.filter((i) => i.fix).length,
    },
    instructions:
      exitCode === 0
        ? "All checks passed. Code is design system compliant."
        : [
            "Design system violations detected.",
            "Fix each issue by replacing the current value with the suggested token.",
            "Re-run `buoy drift check` after making changes to verify fixes.",
          ].join(" "),
  };

  return JSON.stringify(output, null, 2);
}

/**
 * Get list of staged files from git
 */
export function getStagedFiles(): string[] {
  try {
    const output = execSync(
      "git diff --cached --name-only --diff-filter=ACMR",
      {
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    return output
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Filter files to only include scannable extensions
 */
export function filterScannableFiles(files: string[]): string[] {
  const scannableExtensions = [
    // React/JS
    ".tsx",
    ".jsx",
    ".ts",
    ".js",
    // Vue
    ".vue",
    // Svelte
    ".svelte",
    // Angular
    ".component.ts",
    // Templates
    ".blade.php",
    ".erb",
    ".twig",
    ".njk",
    ".html",
    ".cshtml",
    // Tokens
    ".css",
    ".scss",
    ".json",
  ];

  return files.filter((file) =>
    scannableExtensions.some((ext) => file.endsWith(ext)),
  );
}

/**
 * A file or folder inside this project, as the project-relative path ("" for
 * the root). Such a target is checked with the project's own config and
 * tokens; only files outside any project and URLs take the single-source path.
 */
export function projectPathTarget(target: string, cwd: string = process.cwd()): { root: string; path: string } | null {
  const abs = resolve(cwd, target);
  if (!existsSync(abs)) return null;
  const configPath = getConfigPath(cwd);
  const root = configPath ? dirname(configPath) : cwd;
  const rel = relative(root, abs).replace(/\\/g, "/");
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return { root, path: rel };
}

/**
 * Would the project scan read this project-relative path? A folder always
 * counts (its findings are filtered); a file counts when a stylesheet check
 * or a configured source's include globs cover it.
 */
export function projectScansFile(config: BuoyConfig, root: string, path: string): boolean {
  const abs = resolve(root, path);
  if (existsSync(abs) && statSync(abs).isDirectory()) return true;
  // The stylesheet check skips what a source excludes (checkStylesheets).
  if (isCheckedStylesheet(path, configuredExcludes(config))) return true;
  const match = (patterns: unknown) =>
    Array.isArray(patterns) && patterns.some((p) => typeof p === "string" && minimatch(path, p, { dot: true }));
  for (const source of Object.values(config.sources ?? {}) as Array<Record<string, unknown> | undefined>) {
    if (!source || source.enabled === false) continue;
    if ((match(source.include) || match(source.files)) && !match(source.exclude)) return true;
  }
  return false;
}

/**
 * Where a check runs: the project scan, or the single-source check that
 * reads a file on its own. `--tokens` and `--strict-remote` belong to the
 * single-source check and the project scan reads neither, so a file that
 * carries them is checked on its own, and a project, folder or --staged
 * check refuses them rather than ignore them.
 */
export function routePathCheck(
  config: BuoyConfig,
  target: { root: string; path: string } | null,
  options: { staged?: boolean; tokens?: string; strictRemote?: boolean },
): "project" | "single-source" {
  const singleSourceFlags = Boolean(options.tokens || options.strictRemote);
  if (target && target.path !== "" && !options.staged) {
    const abs = resolve(target.root, target.path);
    const folder = existsSync(abs) && statSync(abs).isDirectory();
    if (!folder) {
      const projectReads = projectScansFile(config, target.root, target.path);
      // An Angular component, a .js or a Razor view: the project scan reads
      // it, the single-source check cannot, so the flags have nowhere to go.
      // An extensionless file is judged by its content, as the check would.
      if (singleSourceFlags && projectReads && !singleSourceReads(target.path, () => readFileSync(abs))) {
        const ext = extname(target.path).toLowerCase();
        throw new Error(
          `${target.path} is ${ext ? `a ${ext} file` : "a file with no extension"}, which only the project scan reads, with the project's own tokens; --tokens and --strict-remote check one ${SINGLE_SOURCE_TYPES} file on its own. To check this file, drop --tokens and --strict-remote.`,
        );
      }
      if (singleSourceFlags || !projectReads) return "single-source";
    }
  }
  if (singleSourceFlags) {
    throw new Error("--tokens and --strict-remote apply to a single file or URL check; a project, folder or --staged check uses the project's own tokens and config");
  }
  return "project";
}

/** Is this project-relative file the path, or inside it? */
export function inProjectPath(file: string, path: string): boolean {
  return path === "" || file === path || file.startsWith(`${path}/`);
}

/**
 * Check if a drift signal is from a staged file
 */
export function isFromStagedFile(
  drift: DriftSignal,
  stagedFiles: string[],
): boolean {
  const location = drift.source.location;
  if (!location) return true; // Include drifts without location

  // Extract file path from location (format: "path/to/file.tsx:line")
  const filePath = location.split(":")[0];

  // Check if the file path matches any staged file
  if (!filePath) return true;

  return stagedFiles.some(
    (stagedFile) =>
      filePath === stagedFile ||
      filePath.endsWith(`/${stagedFile}`) ||
      stagedFile.endsWith(`/${filePath}`),
  );
}

/**
 * Calculate a simple maturity score based on tokens and drift
 */
function calculateMaturityScore(tokenCount: number, driftCount: number): number {
  // Base score from having tokens
  let score = Math.min(50, tokenCount * 5); // Up to 50 points for tokens

  // Penalty for drift
  const driftPenalty = Math.min(50, driftCount * 2);
  score += 50 - driftPenalty; // 50 points base minus drift penalty

  return Math.max(0, Math.min(100, score));
}

/**
 * The text result: every value on its line (see check-report.ts), then
 * pass or fail with counts of values, not of grouped findings.
 */
export function printCheckResult(
  drifts: DriftSignal[],
  exitCode: number,
  failOn: Severity | "none",
  report: Omit<Parameters<typeof formatCheckReport>[0], "drifts"> = {},
): void {
  const counts = countBySeverity(drifts);
  if (counts.total === 0) {
    console.log("+ No drift detected");
    return;
  }
  for (const line of formatCheckReport({ drifts, ...report })) console.log(line);
  console.log("");
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const breakdown = (["critical", "warning", "info"] as const)
    .filter((sev) => counts[sev] > 0)
    .map((sev) => `${counts[sev]} ${sev}`)
    .join(", ");
  if (exitCode === 0) {
    const threshold = failOn === "none" ? "--fail-on none" : `none at ${failOn} or above`;
    console.log(`+ Check passed: ${plural(counts.total, "finding")} (${breakdown}), ${threshold}`);
  } else {
    console.log(`x Drift detected: ${plural(counts.total, "finding")} (${breakdown}), --fail-on ${failOn}`);
  }
}

export function createCheckCommand(): Command {
  const cmd = new Command("check")
    .description("Fast drift check for pre-commit hooks")
    .argument("[target]", "Optional local file path or public URL to check directly")
    .option(
      "--fail-on <severity>",
      "Exit 1 if drift at this severity or higher: critical, warning, info, none",
      "critical",
    )
    .option("--url <url>", "Public source file URL to check (supports bare host/path)")
    .option("--tokens <urlOrPath>", "Remote/local token file for single-source checks")
    .option("--fixture <urlOrPath>", "Remote/local fixture manifest JSON (source + tokens + optional config)")
    .option("--strict-remote", "Fail if remote/local single-source check is missing tokens/config context")
    .option("--allow-private-network", "Allow localhost/private IP URLs for remote checks (disabled by default)")
    .option("--remote-timeout-ms <ms>", "Remote fetch timeout in ms", (v) => parseInt(v, 10))
    .option("--remote-max-bytes <bytes>", "Max remote response size in bytes", (v) => parseInt(v, 10))
    .option("--remote-cache", "Enable temporary in-run cache for remote fetches")
    .option("--staged", "Only check staged files (for pre-commit hooks)")
    .option("--quiet", "Suppress all output except errors")
    .option("-v, --verbose", "Show detailed output")
    .option(
      "--format <format>",
      "Output format: text, json, ai-feedback",
      "text",
    )
    .option("--json", "Output as JSON (shorthand for --format json)")
    .option("--preview-comment", "Preview what a PR comment would look like")
    .option("--report", "Report results to Buoy Cloud (requires login)")
    .option("--repo <repo>", "Repository name (owner/repo) for cloud reporting")
    .option("--pr <number>", "PR number for cloud reporting", parseInt)
    .action(async (target: string | undefined, options, command) => {
      const resolvedTarget = typeof target === "string" ? target : command?.args?.[0];
      // --json is shorthand for --format json
      if (options.json) {
        options.format = "json";
      }

      const log = options.quiet
        ? () => {}
        : options.verbose
          ? console.error.bind(console)
          : () => {};

      try {
        const actualInputMode = classifyCheckInput(resolvedTarget, {
          url: options.url,
          fixture: options.fixture,
        });

        const pathTarget = actualInputMode === "local-file" && resolvedTarget ? projectPathTarget(resolvedTarget) : null;

        // Files outside any project, URLs and fixtures: checked on their own.
        const runSingleSource = async (): Promise<void> => {
          if (options.staged) {
            throw new Error("--staged is not supported with --url/--fixture or direct file/URL targets");
          }
          if (options.report) {
            throw new Error("--report is not supported with --url/--fixture or direct file/URL targets");
          }

          const failOn = options.failOn as Severity | "none";
          const remoteResult = await runSingleSourceOrRemoteCheck({
            failOn,
            verbose: options.verbose,
            strictRemote: !!options.strictRemote,
            allowPrivateNetwork: !!options.allowPrivateNetwork,
            timeoutMs: options.remoteTimeoutMs,
            maxBytes: options.remoteMaxBytes,
            cache: !!options.remoteCache,
            tokens: options.tokens,
            fixture: options.fixture,
            url: options.url,
            target: resolvedTarget,
          });

          const drifts = remoteResult.drifts;
          const summary = remoteResult.summary;
          const exitCode = hasDriftsAboveThreshold(drifts, failOn) ? 1 : 0;
          const format = options.format as OutputFormat;

          // Same order as the project route: the preview comes before --format.
          if (options.previewComment) {
            console.log(generatePRCommentPreview(drifts, summary));
            flushAndExit(exitCode);
            return;
          }

          if (format === "ai-feedback") {
            console.log(formatAiFeedback(drifts, exitCode, summary));
            flushAndExit(exitCode);
            return;
          }

          if (format === "json") {
            console.log(JSON.stringify({
              passed: exitCode === 0,
              drifts: drifts.map((d) => ({
                id: d.id,
                type: d.type,
                severity: d.severity,
                message: d.message,
                source: d.source,
                details: d.details,
              })),
              summary,
              sourceContext: remoteResult.sourceContext,
            }, null, 2));
            flushAndExit(exitCode);
            return;
          }

          if (!options.quiet) {
            if (remoteResult.sourceContext.confidence === "reduced") {
              console.log("~ Reduced-confidence remote/single-file check");
              console.log(`  ${remoteResult.sourceContext.reason}`);
              console.log("");
            }
            console.log(`Source: ${remoteResult.sourceContext.source}`);
            console.log(`Context: ${remoteResult.sourceContext.mode}`);
            console.log("");

            printCheckResult(drifts, exitCode, failOn, { limit: options.verbose ? Infinity : undefined });
          }

          flushAndExit(exitCode);
          return;
        };

        if (actualInputMode !== "project" && !pathTarget) {
          await runSingleSource();
          return;
        }

        log("Loading configuration...");
        const existingConfigPath = getConfigPath();
        let config: BuoyConfig;
        let projectRoot = process.cwd();

        if (existingConfigPath) {
          const loaded = await loadConfig();
          config = loaded.config;
          projectRoot = loaded.configPath ? dirname(loaded.configPath) : process.cwd();
          if (options.verbose) {
            log(`Using config: ${existingConfigPath}`);
          }
        } else {
          const auto = await buildAutoConfig(process.cwd());
          config = auto.config;
          projectRoot = process.cwd();
          log("No config found, using auto-detected settings");
        }

        // A file in the project that none of its sources read (a .tsx outside
        // the include globs, a README) would pass without being looked at:
        // check it on its own, as before. So is a file given --tokens.
        if (routePathCheck(config, pathTarget, options) === "single-source") {
          await runSingleSource();
          return;
        }

        // Get staged files if --staged flag is used
        let stagedFiles: string[] = [];
        if (options.staged) {
          stagedFiles = getStagedFiles();
          const scannableStaged = filterScannableFiles(stagedFiles);

          if (scannableStaged.length === 0) {
            log("No scannable files staged, skipping check");
            flushAndExit(0);
          }

          log(`Checking ${scannableStaged.length} staged file(s)...`);
        }

        log("Scanning for drift...");

        // Use consolidated drift analysis service
        const service = new DriftAnalysisService(config, projectRoot);
        // --staged: judge only the staged hunks, not every literal already in
        // the staged files. Other drift types still filter by file below.
        const changedLines = options.staged ? stagedChangedLines(projectRoot) ?? undefined : undefined;
        const result = await service.analyze({
          onProgress: log,
          includeIgnored: false,
          changedLines,
        });

        let drifts = result.drifts;
        let noted = result.noted;

        // Filter to staged files only if --staged is used
        if (options.staged && stagedFiles.length > 0) {
          drifts = drifts.filter((d) => isFromStagedFile(d, stagedFiles));
          noted = noted.filter((n) => stagedFiles.some((f) => f === n.file || f.endsWith(`/${n.file}`) || n.file.endsWith(`/${f}`)));
        }

        // `buoy drift check <file or folder>`: that path's findings only.
        const targetPath = pathTarget ? relative(projectRoot, resolve(pathTarget.root, pathTarget.path)).replace(/\\/g, "/") : "";
        if (targetPath) {
          drifts = drifts.filter((d) => {
            const file = (d.source.location ?? "").replace(/:\d+(?::\d+)?$/, "");
            return file !== "" && inProjectPath(file, targetPath);
          });
          noted = noted.filter((n) => inProjectPath(n.file, targetPath));
        }

        // Determine exit code using shared utility
        const failOn = options.failOn as Severity | "none";
        let exitCode = hasDriftsAboveThreshold(drifts, failOn) ? 1 : 0;

        // Summary counts using shared utility
        const summary = calculateDriftSummary(drifts);

        // Health threshold check (health.failBelow)
        let healthScore: number | null = null;
        let healthFailed = false;
        const failBelow = config.health?.failBelow;
        if (failBelow != null) {
          log("Calculating health score...");
          const dummySpinner = { text: "" };
          const healthMetrics = await gatherHealthMetrics(config, dummySpinner, true, projectRoot);
          const healthResult = calculateHealthScorePillar(healthMetrics);
          healthScore = healthResult.score;

          if (healthScore !== null && healthScore < failBelow) {
            healthFailed = true;
            exitCode = 1;
          }
        }

        // Cloud reporting if --report flag is used
        if (options.report) {
          if (!isLoggedIn()) {
            if (!options.quiet) {
              console.error("Error: Not logged in. Run `buoy ahoy login` first.");
            }
          } else if (!options.repo) {
            if (!options.quiet) {
              console.error("Error: --repo is required for cloud reporting.");
            }
          } else {
            log("Reporting to Buoy Cloud...");

            // Get git metadata
            const gitMeta = getGitMetadata(projectRoot);

            // Scan for tokens and components to include in report
            const orchestrator = new ScanOrchestrator(config, projectRoot);
            const scanStart = Date.now();
            const scanResults = await orchestrator.scan({
              onProgress: log,
            });
            const scanDuration = Date.now() - scanStart;

            // Convert drift signals to report format
            const driftSignals = drifts.map((d) => {
              const location = d.source.location || "";
              const [file, lineStr, colStr] = location.split(":");
              const suggestions = d.details?.suggestions as string[] | undefined;
              const firstSuggestion = suggestions?.[0];
              const actual = d.details?.actual as string | undefined;

              return {
                type: d.type,
                severity: d.severity as 'error' | 'warning' | 'info',
                file: file || d.source.entityName,
                line: lineStr ? parseInt(lineStr, 10) : 1,
                column: colStr ? parseInt(colStr, 10) : undefined,
                value: actual || '',
                message: d.message,
                suggestion: firstSuggestion ? {
                  token: firstSuggestion,
                  value: firstSuggestion,
                  confidence: 0.8,
                  replacement: firstSuggestion,
                } : undefined,
              };
            });

            // Build report input
            const reportInput: ScanReportInput = {
              repo: options.repo,
              commitSha: gitMeta.commitSha || 'unknown',
              branch: gitMeta.branch,
              prNumber: options.pr,
              scanDuration,
              tokens: scanResults.tokens.map((t: DesignToken) => ({
                name: t.name,
                value: typeof t.value === 'object' ? JSON.stringify(t.value) : String(t.value),
                source: t.source.type,
              })),
              components: scanResults.components.map((c: Component) => ({
                name: c.name,
                path: 'path' in c.source ? c.source.path : c.id,
                source: c.source.type,
              })),
              sources: [], // TODO: detect intent sources
              driftSignals,
              maturityScore: calculateMaturityScore(designValueTokens(scanResults.tokens).length, drifts.length),
            };

            const reportResult = await submitScanReport(reportInput);

            if (reportResult.success) {
              log(`Reported to Buoy Cloud (${reportResult.scanId})`);

              // Output PR comment if available
              if (reportResult.prComment?.shouldComment && !options.quiet) {
                console.log("");
                console.log("--- PR Comment ---");
                console.log(reportResult.prComment.body);
                console.log("--- End PR Comment ---");
              }
            } else {
              if (!options.quiet) {
                console.error(`Cloud report failed: ${reportResult.error}`);
              }
            }
          }
        }

        // Handle --preview-comment flag
        if (options.previewComment) {
          console.log(generatePRCommentPreview(drifts, summary));
          flushAndExit(exitCode);
          return;
        }

        // Output based on format
        const format = options.format as OutputFormat;

        if (format === "ai-feedback") {
          console.log(formatAiFeedback(drifts, exitCode, summary));
          flushAndExit(exitCode);
          return;
        }

        if (format === "json") {
          const jsonOutput: Record<string, unknown> = {
            passed: exitCode === 0,
            drifts: drifts.map((d) => ({
              id: d.id,
              type: d.type,
              severity: d.severity,
              message: d.message,
              source: d.source,
              details: d.details,
            })),
            summary,
            // Values the code marks as deliberate: not counted, listed with the reason.
            noted: summarizeNoted(noted),
          };

          if (failBelow != null) {
            jsonOutput.health = {
              score: healthScore,
              threshold: failBelow,
              passed: !healthFailed,
            };
          }

          console.log(JSON.stringify(jsonOutput, null, 2));
          flushAndExit(exitCode);
          return;
        }

        // Default text format
        if (!options.quiet) {
          // "Never used" is judged against the last commit: for staged changes,
          // everything committed; for a path, every committed file outside it.
          let committedColors = options.staged || targetPath ? committedColorFiles(projectRoot) : null;
          if (committedColors && targetPath && !options.staged) {
            for (const [color, files] of committedColors) {
              for (const file of files) if (inProjectPath(file, targetPath)) files.delete(file);
              if (files.size === 0) committedColors.delete(color);
            }
          }
          printCheckResult(drifts, exitCode, failOn, {
            tokens: result.tokens,
            unloadedTokenFiles: result.unloadedTokenFiles,
            committedColors,
            scope: targetPath && !options.staged ? "path" : "change",
            limit: options.verbose ? Infinity : undefined,
            moreHint: `buoy drift check${options.staged ? " --staged" : ""} --json lists every value`,
          });

          if (noted.length > 0) {
            console.log("");
            console.log(formatNotedLine(noted));
          }

          // Show health score when threshold is configured
          if (failBelow != null && healthScore !== null) {
            console.log("");
            if (healthFailed) {
              console.log(`x Health score ${healthScore}/100 is below threshold ${failBelow}`);
            } else {
              console.log(`+ Health score ${healthScore}/100 (threshold: ${failBelow})`);
            }
          }

          // Show upgrade hint when check fails
          const hint = formatUpgradeHint('after-check-fail');
          if (hint) {
            console.log('');
            console.log(hint);
            await sendTelemetry('cli_hint_shown');
          }
        }

        // Opt-in telemetry: ask once (interactive only), then send counts.
        if (!options.quiet) {
          await askForConsent();
          await sendFirstRunOnce();
          await sendTelemetry(summary.total > 0 ? 'cli_drift_found' : 'cli_check_clean', {
            total: summary.total,
            critical: summary.critical,
            warning: summary.warning,
            info: summary.info,
            files: new Set(drifts.map((d) => (d.source.location || '').split(':')[0]).filter(Boolean)).size,
          });
        }

        flushAndExit(exitCode);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!options.quiet) {
          console.error(`Error: ${message}`);
        }
        flushAndExit(1);
      }
    });

  return cmd;
}
