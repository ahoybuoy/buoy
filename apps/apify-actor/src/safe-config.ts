import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildAutoConfig,
  BuoyConfigSchema,
  type BuoyConfig,
} from "@buoy-design/cli";
import {
  assertRealpathInsideSync,
  isUnsafeGlobPattern,
  PathEscapeError,
} from "./containment.js";
import { MAX_CONFIG_FILE_BYTES } from "./limits.js";

const SAFE_CONFIG_FILES = [
  ".buoy.yaml",
  ".buoy.yml",
  ".buoyrc.json",
  ".buoyrc",
] as const;
const EXECUTABLE_CONFIG_FILES = [
  "buoy.config.js",
  "buoy.config.mjs",
  "buoy.config.ts",
  "buoy.config.cjs",
] as const;

export interface LoadedActorConfig {
  config: BuoyConfig;
  warnings: string[];
}

export class UnsafeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeConfigError";
  }
}

function fileExistsNoFollow(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function readSafeConfigFile(
  projectRoot: string,
): { raw: unknown; path: string } | null {
  const rootReal = realpathSync(projectRoot);
  for (const name of SAFE_CONFIG_FILES) {
    const path = join(projectRoot, name);
    if (!fileExistsNoFollow(path)) continue;

    let realPath: string;
    try {
      realPath = assertRealpathInsideSync(rootReal, path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new UnsafeConfigError(
        `Refusing to read ${name}: ${message}`,
      );
    }

    const info = statSync(realPath);
    if (!info.isFile()) {
      throw new UnsafeConfigError(`${name} is not a regular file`);
    }
    if (info.size > MAX_CONFIG_FILE_BYTES) {
      throw new UnsafeConfigError(
        `${name} exceeds ${MAX_CONFIG_FILE_BYTES} bytes`,
      );
    }

    const content = readFileSync(realPath, "utf8");
    const raw =
      name.endsWith(".json") || name === ".buoyrc"
        ? JSON.parse(content)
        : parseYaml(content);
    return { raw, path: realPath };
  }
  return null;
}

function withProjectName(raw: unknown, projectRoot: string): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const config = { ...(raw as Record<string, unknown>) };
  const project = config.project;
  if (project === undefined || project === null) {
    config.project = { name: basename(projectRoot) };
    return config;
  }
  if (
    typeof project === "object" &&
    !Array.isArray(project) &&
    (project as Record<string, unknown>).name === undefined
  ) {
    config.project = {
      ...(project as Record<string, unknown>),
      name: basename(projectRoot),
    };
  }
  return config;
}

function disableRemoteSources(config: BuoyConfig): BuoyConfig {
  return {
    ...config,
    sources: {
      ...config.sources,
      ...(config.sources.figma
        ? { figma: { ...config.sources.figma, enabled: false } }
        : {}),
      ...(config.sources.storybook
        ? { storybook: { ...config.sources.storybook, enabled: false } }
        : {}),
    },
    drift: {
      ...config.drift,
      // Shallow clones do not have the history intent detection needs.
      history: false,
    },
  };
}

function sanitizeTokenPatterns(
  config: BuoyConfig,
  projectRoot: string,
  warnings: string[],
): BuoyConfig {
  const tokens = config.sources.tokens;
  if (!tokens) return config;

  const keep = (patterns: string[] | undefined, label: string): string[] => {
    const kept: string[] = [];
    for (const pattern of patterns ?? []) {
      if (isUnsafeGlobPattern(pattern, projectRoot)) {
        warnings.push(
          `Ignored ${label} pattern '${pattern}' because it escapes the project root.`,
        );
        continue;
      }
      kept.push(pattern);
    }
    return kept;
  };

  return {
    ...config,
    sources: {
      ...config.sources,
      tokens: {
        ...tokens,
        files: keep(tokens.files, "token file"),
        canonical: keep(tokens.canonical, "canonical token"),
      },
    },
  };
}

function mergeOverride(
  base: BuoyConfig,
  override: Record<string, unknown> | undefined,
  projectRoot: string,
): BuoyConfig {
  if (!override) return base;
  const merged = BuoyConfigSchema.parse(
    withProjectName(
      {
        ...base,
        ...override,
        project: {
          ...base.project,
          ...((override.project as object | undefined) ?? {}),
        },
        sources: {
          ...base.sources,
          ...((override.sources as object | undefined) ?? {}),
        },
        drift: {
          ...base.drift,
          ...((override.drift as object | undefined) ?? {}),
        },
      },
      projectRoot,
    ),
  );
  return merged;
}

/**
 * Load Buoy config from an untrusted checkout without importing JS/TS config
 * modules. YAML and JSON are parsed as data; executable configs are ignored.
 */
export async function loadSafeProjectConfig(
  projectRoot: string,
  override?: Record<string, unknown>,
): Promise<LoadedActorConfig> {
  const warnings: string[] = [];
  const rootReal = realpathSync(projectRoot);

  for (const name of EXECUTABLE_CONFIG_FILES) {
    const path = join(projectRoot, name);
    if (!fileExistsNoFollow(path)) continue;
    try {
      assertRealpathInsideSync(rootReal, path);
      warnings.push(
        `Ignored executable config ${name}; the Actor only reads YAML/JSON Buoy config.`,
      );
    } catch (error) {
      if (error instanceof PathEscapeError) {
        warnings.push(
          `Ignored executable config ${name}; it resolves outside the project root.`,
        );
      }
    }
  }

  const auto = await buildAutoConfig(projectRoot);
  let config = auto.config;
  const file = readSafeConfigFile(projectRoot);
  if (file) {
    try {
      config = BuoyConfigSchema.parse(withProjectName(file.raw, projectRoot));
      config = {
        ...config,
        sources: {
          ...auto.config.sources,
          ...config.sources,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(
        `Could not parse ${basename(file.path)} (${message}); falling back to auto-detected config.`,
      );
      config = auto.config;
    }
  }

  config = mergeOverride(config, override, projectRoot);
  config = sanitizeTokenPatterns(config, rootReal, warnings);
  return { config: disableRemoteSources(config), warnings };
}

async function writeTokenFile(path: string, contents: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      await unlink(path);
    } else if (!info.isFile()) {
      throw new UnsafeConfigError(
        `Refusing to overwrite non-file token path ${path}`,
      );
    }
  } catch (error) {
    if (
      !(
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: string }).code === "ENOENT"
      )
    ) {
      throw error;
    }
  }
  await writeFile(path, contents, "utf8");
}

export async function writeInlineTokens(
  projectRoot: string,
  tokens: unknown,
): Promise<string | null> {
  if (tokens === undefined || tokens === null) return null;
  if (typeof tokens === "string") {
    const trimmed = tokens.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      const path = join(projectRoot, ".buoy-actor-tokens.json");
      await writeTokenFile(path, trimmed);
      return path;
    }
    const path = join(projectRoot, ".buoy-actor-tokens.css");
    await writeTokenFile(path, trimmed);
    return path;
  }
  const path = join(projectRoot, ".buoy-actor-tokens.json");
  await writeTokenFile(path, JSON.stringify(tokens, null, 2));
  return path;
}
