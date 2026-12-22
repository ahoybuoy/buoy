import {
  calculateHealthScorePillar,
  generateFixes,
  type HealthMetrics,
} from "@buoy-design/core";
import {
  checkFiles,
  DriftAnalysisService,
  driftHealthCounts,
  summarizeToken,
  toIssue,
} from "@buoy-design/cli";
import { glob } from "glob";
import { assertWithinMaxFiles } from "./files.js";
import { loadSafeProjectConfig, writeInlineTokens } from "./safe-config.js";
import { fixesFromDrifts, serializeDrift } from "./serialize.js";
import type {
  ActorInput,
  RepoAuditResult,
  SnippetAuditResult,
} from "./types.js";
import { mkdtemp, rm, writeFile, mkdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { LoadedActorConfig } from "./safe-config.js";
import { stripEscapingSymlinks } from "./symlinks.js";
import { parseTokenFile, type DesignToken } from "@buoy-design/core";

export async function preflightProjectAudit(
  projectRoot: string,
  input: Pick<ActorInput, "config" | "maxFiles">,
): Promise<{
  maxFiles: number;
  loaded: LoadedActorConfig;
  warnings: string[];
}> {
  await stripEscapingSymlinks(projectRoot);
  const maxFiles = input.maxFiles ?? 4_000;
  await assertWithinMaxFiles(projectRoot, maxFiles);
  const loaded = await loadSafeProjectConfig(projectRoot, input.config);
  return { maxFiles, loaded, warnings: loaded.warnings };
}

export async function auditProjectDirectory(
  projectRoot: string,
  input: Pick<
    ActorInput,
    | "config"
    | "tokens"
    | "maxFiles"
    | "includeFixes"
    | "repositoryUrl"
    | "ref"
    | "subpath"
  >,
): Promise<RepoAuditResult> {
  const warnings: string[] = [];
  await stripEscapingSymlinks(projectRoot);
  const preflight = await preflightProjectAudit(projectRoot, input);
  warnings.push(...preflight.warnings);
  const maxFiles = preflight.maxFiles;
  const loaded = preflight.loaded;

  const tokenPath = await writeInlineTokens(projectRoot, input.tokens);
  const config = tokenPath
    ? {
        ...loaded.config,
        sources: {
          ...loaded.config.sources,
          tokens: {
            ...(loaded.config.sources.tokens ?? {
              enabled: true,
              files: [],
              canonical: [],
            }),
            enabled: true,
            files: [...(loaded.config.sources.tokens?.files ?? []), tokenPath],
          },
        },
      }
    : loaded.config;

  const analysis = await new DriftAnalysisService(config, projectRoot).analyze({
    includeIgnored: false,
  });
  const drifts = analysis.drifts.map(serializeDrift);
  const issues = analysis.drifts.map(toIssue);

  if (input.includeFixes !== false) {
    const uiFiles = await glob(["**/*.{css,scss,tsx,jsx}"], {
      cwd: projectRoot,
      ignore: ["**/node_modules/**", "**/dist/**", "**/.git/**"],
      nodir: true,
    });
    const containedUiFiles: string[] = [];
    let rootReal = projectRoot;
    try {
      rootReal = await realpath(projectRoot);
    } catch {
      rootReal = projectRoot;
    }
    for (const file of uiFiles) {
      const abs = join(projectRoot, file);
      try {
        const fileReal = await realpath(abs);
        const rel = relative(rootReal, fileReal);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
          continue;
        }
        containedUiFiles.push(file);
      } catch {
        continue;
      }
    }
    const lineIssues = await checkFiles(
      containedUiFiles.slice(0, maxFiles),
      projectRoot,
      analysis.tokens,
    );
    for (const issue of lineIssues) {
      issues.push(issue);
    }
  }

  const healthMetrics: HealthMetrics = {
    componentCount: analysis.components.length,
    tokenCount: analysis.tokenCount,
    hasUtilityFramework: Boolean(config.sources.tailwind?.enabled),
    hasDesignSystemLibrary: false,
    ...driftHealthCounts(analysis.drifts),
  };
  const health = calculateHealthScorePillar(healthMetrics);

  const generated =
    input.includeFixes === false
      ? []
      : generateFixes(analysis.drifts, analysis.tokens);
  const fixes = [
    ...fixesFromDrifts(drifts),
    ...generated.map((fix) => ({
      driftId: fix.driftSignalId,
      file: fix.file,
      line: fix.line,
      current: fix.original,
      suggested: fix.replacement,
      confidence: fix.confidence,
    })),
  ];

  const uniqueFixes = new Map<string, (typeof fixes)[number]>();
  for (const fix of fixes) {
    uniqueFixes.set(`${fix.file}:${fix.line ?? ""}:${fix.suggested}`, fix);
  }

  return {
    kind: "repo-audit",
    repositoryUrl: input.repositoryUrl,
    ref: input.ref ?? null,
    subpath: input.subpath ?? null,
    scannedAt: new Date().toISOString(),
    summary: {
      total: analysis.summary.total,
      hardcodedValues: analysis.summary.hardcodedValues,
      critical: analysis.summary.critical,
      warning: analysis.summary.warning,
      info: analysis.summary.info,
      fixable: [...uniqueFixes.values()].length,
      componentCount: analysis.components.length,
      tokenCount: analysis.tokenCount,
      health: {
        score: health.score,
        tier: health.tier,
        suggestions: health.suggestions,
      },
    },
    drifts,
    fixes: input.includeFixes === false ? [] : [...uniqueFixes.values()],
    issues,
    warnings,
  };
}

function tokensFromSpec(tokens: unknown): DesignToken[] {
  if (tokens === undefined || tokens === null) return [];
  if (typeof tokens === "string") {
    const trimmed = tokens.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return parseTokenFile(trimmed);
    }
    return [];
  }
  if (typeof tokens === "object") {
    return parseTokenFile(JSON.stringify(tokens));
  }
  return [];
}

function isJsonTokenSpec(tokens: unknown): boolean {
  if (typeof tokens !== "string") return typeof tokens === "object" && tokens !== null;
  const trimmed = tokens.trim();
  return trimmed.startsWith("{") || trimmed.startsWith("[");
}

export function assertSafeSnippetFilename(filename: string | undefined): string {
  const resolved = filename?.trim() || "Snippet.tsx";
  if (
    resolved.includes("..") ||
    resolved.startsWith("/") ||
    resolved.includes("\\") ||
    resolved.includes("\0")
  ) {
    throw new Error("filename must be a simple relative file name");
  }
  return resolved;
}

export async function auditSnippet(options: {
  code: string;
  filename?: string;
  tokens?: unknown;
}): Promise<SnippetAuditResult> {
  const filename = assertSafeSnippetFilename(options.filename);

  const workDir = await mkdtemp(join(tmpdir(), "buoy-snippet-"));
  try {
    await mkdir(join(workDir, "src"), { recursive: true });
    await writeFile(
      join(workDir, "package.json"),
      JSON.stringify({
        name: "snippet",
        private: true,
        dependencies: { react: "18.3.1" },
      }),
      "utf8",
    );

    const parsedTokens = tokensFromSpec(options.tokens);
    if (options.tokens !== undefined && options.tokens !== null) {
      if (typeof options.tokens === "string" && !isJsonTokenSpec(options.tokens)) {
        await writeFile(
          join(workDir, "src", "tokens.css"),
          options.tokens,
          "utf8",
        );
      } else {
        const payload =
          typeof options.tokens === "string"
            ? options.tokens
            : JSON.stringify(options.tokens, null, 2);
        await writeFile(join(workDir, "src", "tokens.json"), payload, "utf8");
      }
    }

    const relative = filename.includes("/") ? filename : `src/${filename}`;
    const target = join(workDir, relative);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, options.code, "utf8");

    const audit = await auditProjectDirectory(workDir, {
      repositoryUrl: "snippet://local",
      includeFixes: true,
      maxFiles: 50,
    });

    const lineIssues = audit.issues.filter(
      (issue) => issue.file.endsWith(filename) || issue.file.endsWith(relative),
    );
    const issues = lineIssues.length > 0 ? lineIssues : audit.issues;

    return {
      kind: "snippet-audit",
      filename: relative,
      scannedAt: audit.scannedAt,
      summary: {
        total: issues.length,
        warning: issues.filter((i) => i.severity === "warning").length,
        info: issues.filter((i) => i.severity === "info").length,
        fixable: issues.filter((i) => i.suggested || i.tokenSuggestions?.length)
          .length,
        tokenCount: audit.summary.tokenCount,
      },
      issues: issues.map((issue) => toIssueFromUnknown(issue)),
      tokens: parsedTokens.map((token) => {
        const summary = summarizeToken(token);
        return {
          name: summary.name,
          category: summary.category,
          value: summary.value,
        };
      }),
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function toIssueFromUnknown(issue: {
  file: string;
  line?: number;
  type: string;
  severity: string;
  message: string;
  current?: unknown;
  suggested?: string;
  tokenSuggestions?: string[];
}) {
  return {
    file: issue.file,
    ...(issue.line ? { line: issue.line } : {}),
    type: issue.type,
    severity: issue.severity,
    message: issue.message,
    ...(issue.current !== undefined ? { current: issue.current } : {}),
    ...(issue.suggested ? { suggested: issue.suggested } : {}),
    ...(issue.tokenSuggestions?.length
      ? { tokenSuggestions: issue.tokenSuggestions }
      : {}),
  };
}
