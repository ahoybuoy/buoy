import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { parseTokenFile } from "@buoy-design/core";
import { findTokensByValue, summarizeToken } from "@buoy-design/cli";
import {
  assertSafeSnippetFilename,
  auditSnippet,
  preflightProjectAudit,
} from "./audit.js";
import { chargeOrThrow } from "./charge.js";
import { clonePublicGitHubRepo, cleanupClone } from "./github.js";
import { parseActorInput } from "./input.js";
import { MAX_MCP_CODE_BYTES, MAX_TOKENS_BYTES } from "./limits.js";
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

function byteLength(value: unknown): number {
  return Buffer.byteLength(
    typeof value === "string" ? value : JSON.stringify(value ?? null),
    "utf8",
  );
}

export function assertMcpInputSize(
  value: unknown,
  maxBytes: number,
  label: string,
): void {
  if (value === undefined || value === null) return;
  if (byteLength(value) > maxBytes) {
    throw new Error(`${label} exceeds ${maxBytes} bytes`);
  }
}

function parseTokensInput(tokens: unknown): ReturnType<typeof parseTokenFile> {
  assertMcpInputSize(tokens, MAX_TOKENS_BYTES, "tokens");
  return typeof tokens === "string"
    ? parseTokenFile(tokens)
    : parseTokenFile(JSON.stringify(tokens));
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
        const payload = { rules: listDriftRules(), actor: actorInfo() };
        await chargeOrThrow(CHARGE_EVENTS.lightRead, {
          requestId: chargeContext.requestId,
        });
        return jsonResult(payload);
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
        if (!value.trim()) throw new Error("value is required");
        const parsed = parseTokensInput(tokens);
        await chargeOrThrow(CHARGE_EVENTS.lightRead, {
          requestId: chargeContext.requestId,
        });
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
        await preflightProjectAudit(cloned.projectRoot, input);
        await chargeOrThrow(CHARGE_EVENTS.driftAudit, {
          requestId: chargeContext.requestId,
        });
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
        assertMcpInputSize(code, MAX_MCP_CODE_BYTES, "code");
        assertMcpInputSize(tokens, MAX_TOKENS_BYTES, "tokens");
        assertSafeSnippetFilename(filename);
        if (tokens !== undefined && tokens !== null) {
          if (typeof tokens === "string") {
            const trimmed = tokens.trim();
            if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
              parseTokenFile(trimmed);
            }
          } else {
            parseTokenFile(JSON.stringify(tokens));
          }
        }
        await chargeOrThrow(CHARGE_EVENTS.driftAudit, {
          requestId: chargeContext.requestId,
        });
        const audited = await auditSnippet({ code, filename, tokens });
        return jsonResult(audited);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}
