import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyCheckInput,
  looksLikePublicUrl,
  normalizePublicUrl,
  runSingleSourceOrRemoteCheck,
} from "./remote-check.js";

describe("remote-check URL detection", () => {
  it("accepts bare host/path URLs", () => {
    expect(looksLikePublicUrl("buoy.design/ds.astro")).toBe(true);
    expect(looksLikePublicUrl("buoy.design/link")).toBe(true);
    expect(looksLikePublicUrl("www.example.com/path/file.tsx")).toBe(true);
  });

  it("accepts explicit http/https URLs", () => {
    expect(looksLikePublicUrl("https://buoy.design/ds.astro")).toBe(true);
    expect(looksLikePublicUrl("http://example.com/test")).toBe(true);
  });

  it("does not misclassify local paths as URLs", () => {
    expect(looksLikePublicUrl("src/pages/ds.astro")).toBe(false);
    expect(looksLikePublicUrl("./src/pages/ds.astro")).toBe(false);
    expect(looksLikePublicUrl("../fixtures/ds.json")).toBe(false);
    expect(looksLikePublicUrl("/tmp/file.astro")).toBe(false);
    expect(looksLikePublicUrl("C:\\repo\\src\\page.tsx")).toBe(false);
  });

  it("normalizes bare URLs to https", () => {
    expect(normalizePublicUrl("buoy.design/ds.astro")).toBe("https://buoy.design/ds.astro");
    expect(normalizePublicUrl("buoy.design/link")).toBe("https://buoy.design/link");
  });

  it("preserves explicit scheme", () => {
    expect(normalizePublicUrl("http://buoy.design/ds.astro")).toBe("http://buoy.design/ds.astro");
  });
});

describe("classifyCheckInput", () => {
  it("defaults to project mode with no target", () => {
    expect(classifyCheckInput(undefined, {})).toBe("project");
  });

  it("classifies positional local file path correctly", () => {
    expect(classifyCheckInput("src/pages/ds.astro", {})).toBe("local-file");
  });

  it("classifies positional bare URL correctly", () => {
    expect(classifyCheckInput("buoy.design/ds.astro", {})).toBe("remote-url");
  });

  it("prefers --url and --fixture flags over positional target", () => {
    expect(classifyCheckInput("src/pages/ds.astro", { url: "buoy.design/ds.astro" })).toBe("remote-url");
    expect(classifyCheckInput("src/pages/ds.astro", { fixture: "buoy.design/fixture.json" })).toBe("remote-fixture");
  });
});

describe("single-source check of a stylesheet outside any project", () => {
  // Cut from Lambgoat's homepage redesign.
  const css = [
    ".homepage-lead-image { position: relative; aspect-ratio: 1.9; overflow: hidden; background: #292929; border-radius: 3px; }",
    ".homepage-new-music { top: 0; bottom: auto; right: 0; color: #ffbf00; }",
  ].join("\n") + "\n";

  it("checks CSS instead of failing on its temp copy's name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "buoy-single-css-"));
    writeFileSync(join(dir, "home-redesign.css"), css);
    const result = await runSingleSourceOrRemoteCheck({ failOn: "critical", target: join(dir, "home-redesign.css") });
    const values = result.drifts.flatMap((d) => d.details.affectedFiles ?? []);
    expect(values).toEqual(expect.arrayContaining(["colour: #292929 (line 1)", "colour: #ffbf00 (line 2)"]));
  });

  it("checks a stylesheet with an upper-case extension on every platform", async () => {
    // CodeRabbit on #51: the copy kept ".CSS", and the stylesheet check's
    // "**/*.css" glob is case-sensitive on Linux, so no value was reported.
    const dir = mkdtempSync(join(tmpdir(), "buoy-single-css-upper-"));
    writeFileSync(join(dir, "THEME.CSS"), css);
    const result = await runSingleSourceOrRemoteCheck({ failOn: "critical", target: join(dir, "THEME.CSS") });
    const values = result.drifts.flatMap((d) => d.details.affectedFiles ?? []);
    expect(values).toEqual(expect.arrayContaining(["colour: #292929 (line 1)", "colour: #ffbf00 (line 2)"]));
    expect(result.drifts.map((d) => d.source.location ?? "").join(" ")).not.toMatch(/\.CSS\b/);
  });

  it("reads a local file's extension from its name, # and all", async () => {
    // CodeRabbit on #52 (33eaf98): the local path was parsed as a URL, so
    // "#b.tsx" was a fragment and the file was taken for an unsupported .ts.
    const dir = mkdtempSync(join(tmpdir(), "buoy-single-hash-"));
    writeFileSync(join(dir, "a#b.tsx"), "export function Badge() {\n  return <span style={{ color: '#292929' }}>New</span>;\n}\n");
    const result = await runSingleSourceOrRemoteCheck({ failOn: "critical", target: join(dir, "a#b.tsx") });
    expect(result.componentCount).toBe(1);
    expect(result.drifts.map((d) => d.message).join("\n")).toContain("#292929");
  });

  it("names the user's file when the type is not supported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "buoy-single-py-"));
    writeFileSync(join(dir, "theme.py"), "PRIMARY = '#292929'\n");
    await expect(runSingleSourceOrRemoteCheck({ failOn: "critical", target: join(dir, "theme.py") }))
      .rejects.toThrow(`Unsupported source type for drift check: ${join(dir, "theme.py")}`);
  });
});
