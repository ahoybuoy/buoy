import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { createCheckCommand } from "../check.js";

// The single-source route: a file outside any project, checked on its own.
describe("check on a single file", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function check(args: string[]): Promise<{ out: string; exitCode: number | undefined }> {
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logged.push(parts.map(String).join(" "));
    });
    const exited = new Promise<number | undefined>((done) => {
      vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
        done(code);
      }) as never);
    });
    const program = new Command();
    program.exitOverride();
    program.addCommand(createCheckCommand());
    await program.parseAsync(["node", "buoy", "check", ...args]);
    const exitCode = await exited;
    return { out: logged.join("\n"), exitCode };
  }

  it("prints the PR comment preview with --preview-comment", async () => {
    // CodeRabbit on #52: the single-source route printed the text report and
    // ignored --preview-comment.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "buoy-check-single-")));
    const file = join(dir, "site.css");
    writeFileSync(file, ":root { --brand: #ff4f00; }\n.cta { color: #123456; }\n");

    const { out, exitCode } = await check([file, "--preview-comment", "--fail-on", "none"]);
    expect(out).toContain("--- PR Comment Preview ---");
    expect(out).not.toContain("Context: local");
    expect(exitCode).toBe(0);
  });
});
