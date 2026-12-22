import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseTokenFile } from "@buoy-design/core";
import { findTokensByValue, summarizeToken } from "@buoy-design/cli";
import { auditSnippet } from "./audit.js";
import { chargeOrThrow } from "./charge.js";
import { clonePublicGitHubRepo, cleanupClone } from "./github.js";
import { parseActorInput } from "./input.js";
import { actorInfo, listDriftRules } from "./rules.js";
import { CHARGE_EVENTS } from "./types.js";
import { auditProjectDirectory } from "./audit.js";

export interface McpChargeContext {
  requestId?: string;
}

function jsonResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      { type: "text" as const, text: JSON.stringify({ error: message }) },
    ],
    isError: true,
  };
}

export function createBuoyActorMcpServer(
  chargeContext: McpChargeContext = {},
): McpServer {
  const server = new McpServer({
    name: "buoy-design-drift",
    version: "0.8.28",
  });

  server.registerTool(
    "list_drift_rules",
    {
      title: "List Buoy drift rules",
      description:
        "List the design-system drift checks Buoy runs (hardcoded values, contrast, deprecated patterns, and the rest). Cheap metadata lookup.",
      inputSchema: {},
    },
    async () => {
      try {
        await chargeOrThrow(CHARGE_EVENTS.lightRead, {
          requestId: chargeContext.requestId,
        });
        return jsonResult({ rules: listDriftRules(), actor: actorInfo() });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "suggest_token_for_value",
    {
      title: "Suggest a token for a literal value",
      description:
        "Given a token spec (JSON tokens or a list of {name, value, category}) and a literal such as #1a73e8 or 16px, return matching design tokens.",
      inputSchema: {
        value: z
          .string()
          .describe("Literal CSS value, e.g. '#ffffff' or '8px'"),
        tokens: z
          .unknown()
          .describe("Token JSON object, JSON string, or array of tokens"),
        category: z
          .string()
          .optional()
          .describe("Optional category filter such as color or spacing"),
      },
    },
    async ({ value, tokens, category }) => {
      try {
        await chargeOrThrow(CHARGE_EVENTS.lightRead, {
          requestId: chargeContext.requestId,
        });
        const parsed =
          typeof tokens === "string"
            ? parseTokenFile(tokens)
            : parseTokenFile(JSON.stringify(tokens));
        const matches = findTokensByValue(parsed, value, category);
        return jsonResult({
          value,
          matches,
          suggestion: matches[0]
            ? `Use ${matches[0].name} instead of ${value}`
            : null,
          tokens: parsed.slice(0, 50).map(summarizeToken),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "audit_github_repo",
    {
      title: "Audit a public GitHub repo for design drift",
      description:
        "Shallow-clone a public GitHub repository and run Buoy's real drift engine. Returns a health score, structured drift findings, and token/component fix suggestions. Does not install or execute the target repository.",
      inputSchema: {
        repositoryUrl: z
          .string()
          .describe("Public https://github.com/owner/repo URL"),
        ref: z.string().optional().describe("Branch or tag to clone"),
        subpath: z
          .string()
          .optional()
          .describe("Directory inside the repo to scan"),
        config: z
          .record(z.unknown())
          .optional()
          .describe("Optional Buoy config overrides (JSON object)"),
        tokens: z
          .unknown()
          .optional()
          .describe("Optional inline token JSON or CSS"),
        maxFiles: z.number().int().positive().optional(),
        includeFixes: z.boolean().optional(),
      },
    },
    async (args) => {
      let workDir: string | undefined;
      try {
        await chargeOrThrow(CHARGE_EVENTS.driftAudit, {
          requestId: chargeContext.requestId,
        });
        const input = parseActorInput({
          repositoryUrl: args.repositoryUrl,
          ref: args.ref,
          subpath: args.subpath,
          config: args.config,
          tokens: args.tokens,
          maxFiles: args.maxFiles,
          includeFixes: args.includeFixes ?? true,
        });
        const cloned = await clonePublicGitHubRepo(input);
        workDir = cloned.workDir;
        const result = await auditProjectDirectory(cloned.projectRoot, input);
        return jsonResult(result);
      } catch (error) {
        return errorResult(error);
      } finally {
        await cleanupClone(workDir);
      }
    },
  );

  server.registerTool(
    "audit_code_snippet",
    {
      title: "Audit a UI snippet against a token spec",
      description:
        "Check a CSS, TSX, or JSX snippet against a design-token spec using Buoy's value-level drift checks. Returns line-level findings and the token to use.",
      inputSchema: {
        code: z.string().describe("Component, CSS, or UI source to audit"),
        filename: z
          .string()
          .optional()
          .describe(
            "File name used to pick the scanner, e.g. Button.tsx or styles.css",
          ),
        tokens: z
          .unknown()
          .optional()
          .describe("Token JSON object/string or CSS custom properties"),
      },
    },
    async ({ code, filename, tokens }) => {
      try {
        await chargeOrThrow(CHARGE_EVENTS.driftAudit, {
          requestId: chargeContext.requestId,
        });
        const result = await auditSnippet({ code, filename, tokens });
        return jsonResult(result);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}
