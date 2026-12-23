import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * Canonical DESIGN.md locations, highest priority first.
 * Root DESIGN.md wins when both it and docs/DESIGN.md exist.
 */
export const DESIGN_MD_RELATIVE_PATHS = ["DESIGN.md", "docs/DESIGN.md"] as const;

export type DesignMdRelativePath = (typeof DESIGN_MD_RELATIVE_PATHS)[number];

export interface ResolvedDesignMd {
  /** Absolute filesystem path. */
  absolutePath: string;
  /** Project-relative path using `/` separators (`DESIGN.md` or `docs/DESIGN.md`). */
  relativePath: DesignMdRelativePath;
}

/**
 * Resolve the project's DESIGN.md.
 *
 * Precedence: `<projectRoot>/DESIGN.md`, then `<projectRoot>/docs/DESIGN.md`.
 * A present root file still wins even when it later fails to parse or read,
 * so a broken root spec is never silently replaced by docs/DESIGN.md.
 */
export function resolveDesignMd(projectRoot: string): ResolvedDesignMd | null {
  for (const relativePath of DESIGN_MD_RELATIVE_PATHS) {
    const absolutePath = join(projectRoot, relativePath);
    if (!existsSync(absolutePath)) continue;
    return { absolutePath, relativePath };
  }
  return null;
}

/**
 * Default path for writing a DESIGN.md.
 * An explicit path always wins. Otherwise reuse the project's existing spec
 * (root, then docs/) and fall back to root DESIGN.md when neither exists.
 */
export function defaultDesignMdWritePath(
  projectRoot: string,
  explicitPath?: string,
): string {
  if (explicitPath) return explicitPath;
  return resolveDesignMd(projectRoot)?.relativePath ?? "DESIGN.md";
}

/**
 * Resolve a CLI DESIGN.md input path.
 *
 * Explicit paths other than the conventional `DESIGN.md` name are returned
 * unchanged. When the caller asks for `DESIGN.md` (or omits a path) and that
 * file is missing, fall back to `docs/DESIGN.md` if it exists.
 */
export function resolveDesignMdInput(
  file: string | undefined,
  cwd: string = process.cwd(),
): string {
  if (file === "-") return file;

  if (file && file !== "DESIGN.md" && file !== "./DESIGN.md") {
    return file;
  }

  const requested = file ?? "DESIGN.md";
  if (existsSync(join(cwd, requested))) {
    return requested;
  }

  return resolveDesignMd(cwd)?.absolutePath ?? requested;
}

/**
 * Resolve a CLI input and fail with a concise diagnostic when the file is
 * missing. Omitted paths check both DESIGN.md and docs/DESIGN.md.
 */
export function requireDesignMdInput(
  file: string | undefined,
  cwd: string = process.cwd(),
): string {
  if (file === "-") return file;

  const resolved = resolveDesignMdInput(file, cwd);
  const absolute = isAbsolute(resolved) ? resolved : join(cwd, resolved);
  if (existsSync(absolute)) return resolved;

  if (!file) {
    throw new Error(
      "No DESIGN.md found. Looked for DESIGN.md and docs/DESIGN.md.",
    );
  }
  throw new Error(`File not found: ${file}`);
}
