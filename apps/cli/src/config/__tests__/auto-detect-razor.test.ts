import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildAutoConfig } from "../auto-detect.js";
import { ScanOrchestrator } from "../../scan/orchestrator.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "buoy-razor-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("zero-config on an ASP.NET Core site (Lambgoat)", () => {
  // Lambgoat has no package.json, so zero-config found no framework and
  // scanned 0 components; configured for Razor, the same repo has 54.
  const web = "src/Lambgoat.Web";
  const files = {
    [`${web}/Lambgoat.Web.csproj`]: '﻿<Project Sdk="Microsoft.NET.Sdk.Web">\n  <PropertyGroup>\n    <TargetFramework>netcoreapp3.1</TargetFramework>\n',
    [`${web}/Views/Home/Index.cshtml`]: '﻿@model Lambgoat.Web.ViewModels.HomePageViewModel\n@using Lambgoat.Web.Extensions\n\n<partial name="_HomeHighlights" model="Model" />\n',
    [`${web}/Views/Home/_HomeHighlights.cshtml`]: '<section class="homepage-highlights"><h2 class="home-title">Highlights</h2></section>\n',
    [`${web}/Areas/Admin/Views/Shared/_Layout.cshtml`]: "<!DOCTYPE html>\n<html><body>@RenderBody()</body></html>\n",
    // Build output holds copies of the views; never scanned.
    [`${web}/bin/Debug/netcoreapp3.1/Views/Home/Index.cshtml`]: "@model object\n",
  };

  it("detects Razor views and turns on the template scanner for them", async () => {
    const root = project(files);
    const { config, detected } = await buildAutoConfig(root);
    expect(detected.find((d) => d.scanner === "razor")).toMatchObject({
      confidence: "high",
      evidence: `Found ${web}/Lambgoat.Web.csproj and 3 Razor views`,
    });
    expect(config.sources.templates).toEqual({
      enabled: true,
      include: ["**/*.cshtml"],
      exclude: ["**/node_modules/**", "**/bin/**", "**/obj/**"],
      type: "razor",
    });
  });

  it("leaves projects without Razor views alone", async () => {
    const root = project({ "src/app.ts": "export {};\n" });
    const { config, detected } = await buildAutoConfig(root);
    expect(detected.some((d) => d.scanner === "razor")).toBe(false);
    expect(config.sources.templates).toBeUndefined();
  });

  it("keeps Astro components when the same repo has Razor views", async () => {
    // CodeRabbit on #51: the razor case replaced the astro templates source,
    // so .astro files went unscanned in a repo with both.
    const root = project({
      ...files,
      "package.json": JSON.stringify({ name: "site", dependencies: { astro: "^4.0.0" } }),
      "src/components/Card.astro": "---\ninterface Props { title: string }\n---\n<div class=\"card\">{Astro.props.title}</div>\n",
    });
    const { config, detected } = await buildAutoConfig(root);
    expect(detected.map((d) => d.scanner)).toEqual(expect.arrayContaining(["astro", "razor"]));
    expect(config.sources.templates?.include).toEqual(expect.arrayContaining(["**/*.cshtml", "src/**/*.astro"]));

    const { components } = await new ScanOrchestrator(config, root).scan({ sources: ["templates"] });
    const card = components.find((c) => c.name === "Card");
    expect(card?.source).toMatchObject({ type: "astro", path: "src/components/Card.astro" });
    expect(card?.props.map((p) => p.name)).toEqual(["title"]);
    expect(components.filter((c) => (c.source as { path: string }).path.endsWith(".cshtml")).every((c) => c.source.type === "razor")).toBe(true);
  });
});
