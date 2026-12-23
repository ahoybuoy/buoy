import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findTokenFiles } from "../auto-detect.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "buoy-token-files-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

describe("zero-config token file discovery", () => {
  it("leaves out libraries copied into the repo and minified bundles (Lambgoat)", async () => {
    // Lambgoat (ASP.NET Core): its own tokens.css, and CKEditor's sample
    // stylesheet, Font Awesome and a site.min.css bundle under wwwroot.
    const web = "src/Lambgoat.Web/wwwroot";
    const root = project({
      [`${web}/css/tokens.css`]: ":root {\n    --color-primary:        #7c3aed;\n    --color-primary-dark:   #6d28d9;\n    --color-surface:     #ffffff;\n}\n",
      [`${web}/css/site.min.css`]: ":root {--color-primary:#7c3aed;--color-primary-dark:#6d28d9;--color-surface:#ffffff;}",
      [`${web}/assets/vendor/ckeditor5/sample/styles.css`]: ":root {\n\t--ck-sample-base-spacing: 2em;\n\t--ck-sample-color-white: #fff;\n\t--ck-sample-color-green: #279863;\n}\n",
      [`${web}/assets/vendor/fontawesome/css/all.css`]: ":root, :host {\n  --fa-style-family-classic: 'Font Awesome 6 Free';\n  --fa-font-solid: normal 900 1em/1 'Font Awesome 6 Free';\n  --fa-font-regular: normal 400 1em/1 'Font Awesome 6 Free';\n}\n",
    });
    expect(await findTokenFiles(root)).toEqual([`${web}/css/tokens.css`]);
  });

  it("discovers docs/DESIGN.md as a token source", async () => {
    const root = project({
      "docs/DESIGN.md": "---\nname: Docs\ncolors:\n  primary: \"#1a1c1e\"\n---\n",
      "src/tokens.css": ":root {\n  --color-primary: #7c3aed;\n  --color-surface: #ffffff;\n  --color-text: #111111;\n}\n",
    });
    const files = await findTokenFiles(root);
    expect(files).toContain("docs/DESIGN.md");
    expect(files.indexOf("docs/DESIGN.md")).toBeLessThan(
      files.indexOf("src/tokens.css"),
    );
  });
});
