import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFiles } from "../file-check.js";

describe("checkFiles project root containment", () => {
  it("does not read a symlink that resolves outside the project root", async () => {
    const outside = mkdtempSync(join(tmpdir(), "buoy-check-out-"));
    const project = mkdtempSync(join(tmpdir(), "buoy-check-in-"));
    writeFileSync(
      join(outside, "Secret.tsx"),
      `export function Secret() { return <div style={{ color: "#ff00aa" }} />; }\n`,
    );
    writeFileSync(
      join(project, "Keep.tsx"),
      `export function Keep() { return <div style={{ color: "#111111" }} />; }\n`,
    );
    symlinkSync(join(outside, "Secret.tsx"), join(project, "Leak.tsx"));

    const issues = await checkFiles(
      ["Leak.tsx", "Keep.tsx"],
      project,
      [],
    );
    const haystack = JSON.stringify(issues);
    expect(haystack).not.toMatch(/#ff00aa/i);
    expect(haystack).toMatch(/#111111/i);
  });
});
