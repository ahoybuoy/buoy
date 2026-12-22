import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  buildAutoConfig,
  BuoyConfigSchema,
  type BuoyConfig,
} from "@buoy-design/cli";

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

function readSafeConfigFile(
  projectRoot: string,
): { raw: unknown; path: string } | null {
  for (const name of SAFE_CONFIG_FILES) {
    const path = join(projectRoot, name);
    if (!existsSync(path)) continue;
    const content = readFileSync(path, "utf8");
    const raw =
      name.endsWith(".json") || name === ".buoyrc"
        ? JSON.parse(content)
        : parseYaml(content);
    return { raw, path };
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
  for (const name of EXECUTABLE_CONFIG_FILES) {
    if (existsSync(join(projectRoot, name))) {
      warnings.push(
        `Ignored executable config ${name}; the Actor only reads YAML/JSON Buoy config.`,
      );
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
  return { config: disableRemoteSources(config), warnings };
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
      await writeFile(path, trimmed, "utf8");
      return path;
    }
    const path = join(projectRoot, ".buoy-actor-tokens.css");
    await writeFile(path, trimmed, "utf8");
    return path;
  }
  const path = join(projectRoot, ".buoy-actor-tokens.json");
  await writeFile(path, JSON.stringify(tokens, null, 2), "utf8");
  return path;
}
