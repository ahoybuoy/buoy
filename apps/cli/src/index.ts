import { Command } from "commander";
import pkg from "../package.json" with { type: "json" };
import {
  createShowCommand,
  createDriftCommand,
  createDockCommand,
  createAhoyCommand,
  createDesignMdCommand,
  createSystemCommand,
  createRescueCommand,
  createMcpCommand,
} from "./commands/index.js";
import { createCaptureCommand, createSeeCommand } from "./commands/capture.js";

export function createCli(): Command {
  const program = new Command();

  program
    .name("buoy")
    .description("Observe and evolve your code-first design system")
    .version(pkg.version)
    .configureHelp({
      sortSubcommands: false,
      subcommandTerm: (cmd) => cmd.name(),
    })
    .addHelpText(
      "after",
      `
Command Groups:
  View               show (components, tokens, drift, health, history, config, skills, agents, context, hooks, commands, graph, plugins, all), system
  Product Journey    rescue (plan, apply, verify, guard, report, rollback)
  Drift Actions      drift (scan, check, fix, ignore)
  Setup              dock (config, skills, agents, context, hooks, commands, plugins, tokens, graph)
  Cloud              ahoy (login, logout, status, github, gitlab, billing, plans)
  Design             designmd (lint, diff, export, init)

Quick Start:
  $ buoy show all           # everything an AI agent needs
  $ buoy show drift         # design system violations
  $ buoy rescue plan        # baseline and safe repair plan
  $ buoy dock               # set up config, skills, agents, hooks
`,
    );

  // === View (read-only) ===
  program.addCommand(createShowCommand());
  program.addCommand(createCaptureCommand());
  program.addCommand(createSeeCommand());
  program.addCommand(createSystemCommand());

  // === Complete product journey ===
  program.addCommand(createRescueCommand());

  // === Drift Actions ===
  program.addCommand(createDriftCommand());

  // === Setup ===
  program.addCommand(createDockCommand());

  // === Cloud ===
  program.addCommand(createAhoyCommand());

  // === Design ===
  program.addCommand(createDesignMdCommand());

  // Agent integration: MCP server, client config, Claude Code hook
  program.addCommand(createMcpCommand());

  return program;
}

// Re-export config utilities for user config files
export { defineConfig } from "./config/schema.js";
export type { BuoyConfig } from "./config/schema.js";

// Scan / drift engine for non-CLI hosts (Apify Actor, services)
export {
  DriftAnalysisService,
  calculateDriftSummary,
  OPT_IN_DRIFT_TYPES,
  ScanOrchestrator,
  buildAutoConfig,
  BuoyConfigSchema,
  driftHealthCounts,
  checkFiles,
  extractFileSignals,
  issuesFromSignals,
  applyFileIgnoreRules,
  findTokensByValue,
  summarizeToken,
  toIssue,
} from "./engine.js";
export type {
  DriftAnalysisOptions,
  DriftAnalysisResult,
  FileIssue,
  DriftIssue,
  TokenSummary,
} from "./engine.js";
