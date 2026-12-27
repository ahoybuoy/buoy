import { z } from "zod";
import {
  assertRealpathInsideSync,
  PathEscapeError,
} from "./containment.js";
import { MAX_CONFIG_BYTES, MAX_TOKENS_BYTES } from "./limits.js";
import type { ActorInput } from "./types.js";

export const DEFAULT_MAX_FILES = 4_000;
export const MAX_MAX_FILES = 20_000;

const JsonObjectSchema = z.record(z.unknown());

export const ActorInputSchema = z.object({
  repositoryUrl: z.string().min(1, "repositoryUrl is required"),
  ref: z.string().min(1).max(200).optional(),
  subpath: z.string().min(1).max(500).optional(),
  config: z.union([JsonObjectSchema, z.string()]).optional(),
  tokens: z.unknown().optional(),
  maxFiles: z.number().int().positive().max(MAX_MAX_FILES).optional(),
  includeFixes: z.boolean().optional(),
  monitorKey: z.string().min(1).max(200).optional(),
  diffMode: z.boolean().optional(),
});

export class InputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputValidationError";
  }
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(
    typeof value === "string" ? value : JSON.stringify(value ?? null),
    "utf8",
  );
}

function parseMaybeJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    throw new InputValidationError(`${label} must be valid JSON`);
  }
}

export function parseActorInput(raw: unknown): ActorInput {
  const parsed = ActorInputSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new InputValidationError(
      issue
        ? `${issue.path.join(".") || "input"}: ${issue.message}`
        : "Invalid input",
    );
  }

  const config = parseMaybeJson(parsed.data.config, "config");
  if (config !== undefined) {
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config)
    ) {
      throw new InputValidationError("config must be a JSON object");
    }
    if (byteLength(config) > MAX_CONFIG_BYTES) {
      throw new InputValidationError(
        `config exceeds ${MAX_CONFIG_BYTES} bytes`,
      );
    }
  }

  const tokens = parseMaybeJson(parsed.data.tokens, "tokens");
  if (tokens !== undefined && byteLength(tokens) > MAX_TOKENS_BYTES) {
    throw new InputValidationError(`tokens exceeds ${MAX_TOKENS_BYTES} bytes`);
  }

  return {
    repositoryUrl: parsed.data.repositoryUrl.trim(),
    ...(parsed.data.ref ? { ref: parsed.data.ref.trim() } : {}),
    ...(parsed.data.subpath ? { subpath: parsed.data.subpath.trim() } : {}),
    ...(config !== undefined
      ? { config: config as Record<string, unknown> }
      : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    maxFiles: parsed.data.maxFiles ?? DEFAULT_MAX_FILES,
    includeFixes: parsed.data.includeFixes ?? true,
    ...(parsed.data.monitorKey
      ? { monitorKey: parsed.data.monitorKey.trim() }
      : {}),
    diffMode: parsed.data.diffMode ?? Boolean(parsed.data.monitorKey),
  };
}

const SAFE_REF = /^(?!.*\.\.)[A-Za-z0-9._\/-]+$/;
const SAFE_MONITOR_KEY = /^[A-Za-z0-9._:-]+$/;

export function assertSafeRef(ref: string | undefined): void {
  if (!ref) return;
  if (!SAFE_REF.test(ref) || ref.startsWith("-") || ref.includes("//")) {
    throw new InputValidationError(`Unsafe git ref: ${ref}`);
  }
}

export function assertSafeMonitorKey(key: string | undefined): void {
  if (!key) return;
  if (!SAFE_MONITOR_KEY.test(key)) {
    throw new InputValidationError(
      "monitorKey may only contain letters, numbers, '.', '_', ':', and '-'",
    );
  }
}

export function resolveSafeSubpath(
  root: string,
  subpath: string | undefined,
): string {
  if (!subpath) return root;
  if (
    subpath.includes("\0") ||
    subpath.startsWith("/") ||
    subpath.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(subpath)
  ) {
    throw new InputValidationError(
      "subpath must be a relative path inside the repository",
    );
  }
  const parts = subpath.split(/[\\/]+/).filter(Boolean);
  if (parts.some((part) => part === ".." || part === ".")) {
    throw new InputValidationError(
      "subpath must not contain '.' or '..' segments",
    );
  }
  const resolved =
    parts.length === 0
      ? root
      : `${root.replace(/\/+$/, "")}/${parts.join("/")}`;
  try {
    assertRealpathInsideSync(root, resolved, { allowMissing: true });
  } catch (error) {
    if (error instanceof PathEscapeError) {
      throw new InputValidationError(
        "subpath must stay inside the repository (symlinks cannot escape the clone root)",
      );
    }
    throw error;
  }
  return resolved;
}
