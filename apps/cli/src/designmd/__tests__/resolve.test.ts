import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultDesignMdWritePath,
  requireDesignMdInput,
  resolveDesignMd,
  resolveDesignMdInput,
} from "../resolve.js";

const dirs: string[] = [];

function project(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "buoy-designmd-resolve-"));
  dirs.push(root);
  for (const [path, content] of Object.entries(files)) {
    const abs = join(root, path);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveDesignMd", () => {
  it("returns root DESIGN.md when it exists", () => {
    const root = project({ "DESIGN.md": "root" });
    expect(resolveDesignMd(root)).toEqual({
      absolutePath: join(root, "DESIGN.md"),
      relativePath: "DESIGN.md",
    });
  });

  it("falls back to docs/DESIGN.md when root DESIGN.md is absent", () => {
    const root = project({ "docs/DESIGN.md": "docs" });
    expect(resolveDesignMd(root)).toEqual({
      absolutePath: join(root, "docs", "DESIGN.md"),
      relativePath: "docs/DESIGN.md",
    });
  });

  it("prefers root DESIGN.md when both files exist", () => {
    const root = project({
      "DESIGN.md": "root",
      "docs/DESIGN.md": "docs",
    });
    expect(resolveDesignMd(root)?.relativePath).toBe("DESIGN.md");
  });

  it("returns null when neither file exists", () => {
    expect(resolveDesignMd(project())).toBeNull();
  });
});

describe("defaultDesignMdWritePath", () => {
  it("writes to root DESIGN.md by default when no spec exists", () => {
    expect(defaultDesignMdWritePath(project())).toBe("DESIGN.md");
  });

  it("reuses docs/DESIGN.md when that is the existing spec", () => {
    const root = project({ "docs/DESIGN.md": "docs" });
    expect(defaultDesignMdWritePath(root)).toBe("docs/DESIGN.md");
  });

  it("keeps root DESIGN.md when both files exist", () => {
    const root = project({
      "DESIGN.md": "root",
      "docs/DESIGN.md": "docs",
    });
    expect(defaultDesignMdWritePath(root)).toBe("DESIGN.md");
  });

  it("honors an explicit output path", () => {
    const root = project({ "docs/DESIGN.md": "docs" });
    expect(defaultDesignMdWritePath(root, "custom/SPEC.md")).toBe(
      "custom/SPEC.md",
    );
  });
});

describe("resolveDesignMdInput", () => {
  it("returns stdin unchanged", () => {
    expect(resolveDesignMdInput("-")).toBe("-");
  });

  it("returns an explicit non-default path unchanged", () => {
    expect(resolveDesignMdInput("specs/THEME.md")).toBe("specs/THEME.md");
  });

  it("falls back to docs/DESIGN.md when DESIGN.md is requested but missing", () => {
    const root = project({ "docs/DESIGN.md": "docs" });
    expect(resolveDesignMdInput("DESIGN.md", root)).toBe(
      join(root, "docs", "DESIGN.md"),
    );
  });

  it("keeps root DESIGN.md when it exists", () => {
    const root = project({
      "DESIGN.md": "root",
      "docs/DESIGN.md": "docs",
    });
    writeFileSync(join(root, "DESIGN.md"), "root");
    expect(resolveDesignMdInput("DESIGN.md", root)).toBe("DESIGN.md");
  });
});

describe("requireDesignMdInput", () => {
  it("names both candidate paths when the default spec is missing", () => {
    const root = project();
    expect(() => requireDesignMdInput(undefined, root)).toThrow(
      "No DESIGN.md found. Looked for DESIGN.md and docs/DESIGN.md.",
    );
  });

  it("reports the explicit path when that file is missing", () => {
    const root = project({ "docs/DESIGN.md": "docs" });
    expect(() => requireDesignMdInput("specs/THEME.md", root)).toThrow(
      "File not found: specs/THEME.md",
    );
  });

  it("returns docs/DESIGN.md when the default spec lives there", () => {
    const root = project({ "docs/DESIGN.md": "docs" });
    expect(requireDesignMdInput(undefined, root)).toBe(
      join(root, "docs", "DESIGN.md"),
    );
  });
});
