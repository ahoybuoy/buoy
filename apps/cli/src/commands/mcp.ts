/**
 * buoy mcp - Connect coding agents to this repo's design system.
 *
 *   buoy mcp serve            stdio MCP server (tokens, drift checks, context)
 *   buoy mcp install [client] write .mcp.json / .cursor/mcp.json and the Claude Code hooks
 *   buoy mcp hook             Claude Code PostToolUse hook: check the edited file
 *   buoy mcp hook --stop      Claude Code Stop hook: check changed UI files on the branch
 *   buoy mcp hook --cursor    The same check for Cursor's postToolUse hook (JSON on stdout, never blocks)
 */
import { Command } from "commander";
import pkg from "../../package.json" with { type: "json" };
import { installClient, MCP_CLIENTS, type McpClient } from "../mcp/install.js";
import {
  cursorHookOutput,
  emitHookResult,
  filePathFromHookPayload,
  hookErrorLine,
  normalizeMaxTries,
  parseCursorHookPayload,
  runHook,
  runStopHook,
} from "../mcp/hook.js";

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function createMcpCommand(): Command {
  const cmd = new Command("mcp").description(
    "Connect coding agents (Claude Code, Cursor, Codex) to your design system",
  );

  cmd
    .command("serve")
    .description("Run the MCP server over stdio (agents start this for you)")
    .action(async () => {
      const { serveStdio } = await import("../mcp/server.js");
      await serveStdio({ cwd: process.cwd(), version: pkg.version });
    });

  cmd
    .command("install [client]")
    .description(
      `Write agent config for ${MCP_CLIENTS.join(", ")} or "all" (default: claude)`,
    )
    .option("--no-hook", "Skip the Claude Code PostToolUse drift hook")
    .action((client: string | undefined, options: { hook: boolean }) => {
      const wanted =
        client === "all" ? MCP_CLIENTS : [(client ?? "claude") as McpClient];
      for (const c of wanted) {
        if (!MCP_CLIENTS.includes(c)) {
          console.error(
            `Unknown client "${c}". Choose one of: ${MCP_CLIENTS.join(", ")}, all`,
          );
          process.exit(1);
        }
      }
      for (const c of wanted) {
        try {
          const result = installClient(c, process.cwd(), {
            hook: options.hook,
          });
          console.log(`${c}: wrote ${result.files.join(", ")}`);
        } catch (error) {
          // e.g. an existing config that is not valid JSON: never overwrite it.
          console.error(
            `${c}: ${error instanceof Error ? error.message : String(error)}`,
          );
          process.exit(1);
        }
      }
      console.log("");
      console.log(
        "Agents in this repo can now call context_for_file, list_design_tokens, find_token_for_value, check_ui_against_design_system and design_system_context.",
      );
      if (wanted.includes("claude") && options.hook !== false) {
        console.log(
          "Claude Code will also get drift feedback after every Edit/Write of a style file.",
        );
        console.log(
          "A Stop hook checks changed UI files before Claude finishes, and edits to .buoy.yaml and buoy.config.* are denied.",
        );
      }
      console.log("");
      console.log(
        "Catch what agents and people miss on every pull request, free:",
      );
      console.log(
        "  https://github.com/marketplace/buoy-design  (install the GitHub App; no Buoy account needed)",
      );
    });

  cmd
    .command("hook")
    .description(
      "PostToolUse hook: reads the Claude Code payload on stdin and reports drift in the edited file",
    )
    .option(
      "--file <path>",
      "Check this file instead of reading stdin (PostToolUse)",
    )
    .option(
      "--cursor",
      "Read a Cursor postToolUse payload and answer with additional_context JSON (always exits 0)",
    )
    .option(
      "--stop",
      "Stop hook: check changed UI files on the branch and block while design drift remains",
    )
    .option(
      "--cloud-only",
      "With --stop, skip the check unless CLAUDE_CODE_REMOTE is true",
    )
    .option(
      "--max-tries <n>",
      "With --stop, let Claude finish after this many failed checks in the session (default: 3)",
      "3",
    )
    .action(
      async (options: {
        file?: string;
        cursor?: boolean;
        stop?: boolean;
        cloudOnly?: boolean;
        maxTries?: string;
      }) => {
        // --stop wins over --cursor: Cursor never exits 2, and Stop is a Claude Code event.
        if (options.cursor && !options.stop) {
          try {
            // --file is relative to where the command runs; a payload carries its own project root.
            const input = options.file
              ? { cwd: process.cwd(), file: options.file }
              : parseCursorHookPayload(await readStdin());
            const cwd =
              input.cwd ?? process.env.CURSOR_PROJECT_DIR ?? process.cwd();
            const output = cursorHookOutput(await runHook(cwd, input.file));
            // Exiting before a piped write drains would hand Cursor truncated JSON.
            if (output)
              await new Promise<void>((done) =>
                process.stdout.write(`${output}\n`, () => done()),
              );
          } catch (error) {
            // Never block or break Cursor's agent; the reason goes to Cursor's hook log.
            console.error(hookErrorLine(error));
          }
          process.exit(0);
        }
        let result;
        try {
          result = options.stop
            ? await runStopHook(process.cwd(), await readStdin(), {
                cloudOnly: options.cloudOnly === true,
                maxTries: normalizeMaxTries(options.maxTries),
                remote: process.env.CLAUDE_CODE_REMOTE,
              })
            : await runHook(
                process.cwd(),
                options.file ?? filePathFromHookPayload(await readStdin()),
              );
        } catch (error) {
          // A broken hook must never block the agent.
          result = { exitCode: 0 as const, message: hookErrorLine(error) };
        }
        // Exit 2 must print a stdout line. Empty stdout plus "no such file" on stderr
        // makes Claude Code treat the hook script as missing.
        await emitHookResult(result);
        process.exit(result.exitCode);
      },
    );

  return cmd;
}
