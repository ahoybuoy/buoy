import { writeFileSync } from "node:fs";
import { Command } from "commander";
import { lintDesignMd } from "./lint.js";
import { diffDesignMd } from "./diff.js";
import { exportDesignMd } from "./export.js";
import { discoverAndGenerate } from "./init.js";
import { requireDesignMdInput } from "../../designmd/resolve.js";

function failCli(err: unknown): never {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

export function createDesignMdCommand(): Command {
  const cmd = new Command("designmd")
    .description("Author and validate DESIGN.md files (DESIGN.md or docs/DESIGN.md)")
    .configureHelp({ sortSubcommands: false });

  cmd
    .command("lint [file]")
    .description(
      "Validate a DESIGN.md file (default: DESIGN.md, then docs/DESIGN.md; use '-' for stdin)",
    )
    .action((file?: string) => {
      try {
        const { exitCode, json } = lintDesignMd({
          file: requireDesignMdInput(file),
        });
        process.stdout.write(JSON.stringify(json, null, 2) + "\n");
        process.exit(exitCode);
      } catch (err) {
        failCli(err);
      }
    });

  cmd
    .command("diff <before> <after>")
    .description("Compare two DESIGN.md files for token regressions")
    .action((before: string, after: string) => {
      try {
        const { exitCode, json } = diffDesignMd({ before, after });
        process.stdout.write(JSON.stringify(json, null, 2) + "\n");
        process.exit(exitCode);
      } catch (err) {
        failCli(err);
      }
    });

  cmd
    .command("export [file]")
    .description(
      "Export DESIGN.md tokens to tailwind or dtcg format (default: DESIGN.md, then docs/DESIGN.md)",
    )
    .requiredOption("--format <format>", "tailwind | dtcg")
    .action((file: string | undefined, opts: { format: string }) => {
      if (opts.format !== "tailwind" && opts.format !== "dtcg") {
        process.stderr.write(`Unknown format: ${opts.format}\n`);
        process.exit(1);
      }
      try {
        const { exitCode, stdout } = exportDesignMd({
          file: requireDesignMdInput(file),
          format: opts.format,
        });
        process.stdout.write(stdout + "\n");
        process.exit(exitCode);
      } catch (err) {
        failCli(err);
      }
    });

  cmd
    .command("init")
    .description("Generate a DESIGN.md from discovered tokens")
    .option(
      "-o, --output <path>",
      "Write to file (default: stdout). Root DESIGN.md is the usual path; pass docs/DESIGN.md to write there.",
    )
    .option("--name <name>", "Design system name", "Untitled")
    .action(async (opts: { output?: string; name: string }) => {
      const md = await discoverAndGenerate({
        cwd: process.cwd(),
        name: opts.name,
      });
      if (opts.output) writeFileSync(opts.output, md);
      else process.stdout.write(md);
    });

  return cmd;
}
