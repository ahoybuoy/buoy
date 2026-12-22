import { request } from "node:http";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkFiles, ScanOrchestrator } from "@buoy-design/cli";
import { ReactComponentScanner, TokenScanner } from "@buoy-design/scanners/git";
import { auditSnippet } from "../audit.js";
import { setChargeAdapter } from "../charge.js";
import {
  assertCloneSize,
  clonePublicGitHubRepo,
  gitChildEnv,
  isPrivateIp,
} from "../github.js";
import { startHttpServer, type StartedServer } from "../http-server.js";
import { resolveSafeSubpath, InputValidationError } from "../input.js";
import {
  MAX_HTTP_BODY_BYTES,
  MAX_MCP_CODE_BYTES,
  MAX_TOKENS_BYTES,
} from "../limits.js";
import {
  loadSafeProjectConfig,
  UnsafeConfigError,
  writeInlineTokens,
} from "../safe-config.js";

let started: StartedServer | undefined;

afterEach(async () => {
  setChargeAdapter(null);
  vi.unstubAllEnvs();
  if (started) {
    await started.close();
    started = undefined;
  }
});

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function mcpRpc(
  port: number,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

function requestWithHost(
  port: number,
  host: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/health",
        method: "GET",
        headers: { Host: host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

describe("path traversal and symlink containment", () => {
  it("rejects config files and token reads that escape via symlink or ..", async () => {
    const outside = tempDir("buoy-outside-");
    writeFileSync(
      join(outside, "secret.yaml"),
      "project:\n  name: leaked-secret-name\n",
    );
    writeFileSync(
      join(outside, "secret.css"),
      ":root { --leaked-secret: #abcdef; }\n",
    );

    const root = tempDir("buoy-clone-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "tokens.css"), ":root { --ok: #111111; }\n");
    symlinkSync(join(outside, "secret.yaml"), join(root, ".buoy.yaml"));

    await expect(loadSafeProjectConfig(root)).rejects.toBeInstanceOf(
      UnsafeConfigError,
    );

    const tokenRoot = tempDir("buoy-tokens-");
    writeFileSync(join(tokenRoot, "tokens.css"), ":root { --ok: #111111; }\n");
    symlinkSync(join(outside, "secret.css"), join(tokenRoot, "leak.css"));
    const scanner = new TokenScanner({
      projectRoot: tokenRoot,
      files: ["leak.css", "../secret.css", join(outside, "secret.css")],
    });
    const scanned = await scanner.scan();
    expect(
      scanned.items.some((token) => token.name === "--leaked-secret"),
    ).toBe(false);
    expect(scanned.items.some((token) => token.name === "--ok")).toBe(true);

    const cloneRoot = tempDir("buoy-subpath-");
    mkdirSync(join(cloneRoot, "packages"), { recursive: true });
    symlinkSync(outside, join(cloneRoot, "escape"));
    expect(() => resolveSafeSubpath(cloneRoot, "escape")).toThrow(
      InputValidationError,
    );
    expect(() => resolveSafeSubpath(cloneRoot, "../outside")).toThrow(
      InputValidationError,
    );
  });

  it("strips caller token file patterns that escape the project root", async () => {
    const root = tempDir("buoy-override-");
    writeFileSync(join(root, "tokens.css"), ":root { --ok: #111111; }\n");
    const loaded = await loadSafeProjectConfig(root, {
      sources: {
        tokens: {
          enabled: true,
          files: ["tokens.css", "../outside.css", "/etc/passwd"],
        },
      },
    });
    expect(loaded.config.sources.tokens?.files).toEqual(["tokens.css"]);
    expect(loaded.warnings.join("\n")).toMatch(/escapes the project root/);
  });

  it("does not scan a component symlink that resolves outside the project root", async () => {
    const outside = tempDir("buoy-react-out-");
    writeFileSync(
      join(outside, "Secret.tsx"),
      `export function LeakedSecret() { return <div style={{ color: "#ff00aa" }} />; }\n`,
    );
    const root = tempDir("buoy-react-in-");
    writeFileSync(
      join(root, "Keep.tsx"),
      `export function Keep() { return <div />; }\n`,
    );
    symlinkSync(join(outside, "Secret.tsx"), join(root, "Leak.tsx"));

    const scanner = new ReactComponentScanner({
      projectRoot: root,
      include: ["**/*.tsx", "../**/*.tsx"],
    });
    const result = await scanner.scan();
    expect(result.items.some((item) => item.name === "LeakedSecret")).toBe(
      false,
    );
    expect(result.items.some((item) => item.name === "Keep")).toBe(true);

    const issues = await checkFiles(["Leak.tsx", "Keep.tsx"], root, []);
    expect(JSON.stringify(issues)).not.toMatch(/#ff00aa/i);
  });

  it("does not apply a DESIGN.md symlink that resolves outside the project root", async () => {
    const outside = tempDir("buoy-design-out-");
    writeFileSync(
      join(outside, "DESIGN.md"),
      `---\nname: Leaked\ncolors:\n  leaked-secret: "#abcdef"\n---\n`,
    );
    const root = tempDir("buoy-design-in-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "tokens.css"), ":root { --ok: #111111; }\n");
    symlinkSync(join(outside, "DESIGN.md"), join(root, "DESIGN.md"));

    const orchestrator = new ScanOrchestrator(
      {
        project: { name: "fixture" },
        sources: { tokens: { enabled: true, files: ["src/tokens.css"] } },
        drift: { ignore: [], severity: {} },
      } as any,
      root,
    );
    const result = await orchestrator.scan({ sources: ["tokens"] });
    expect(result.tokens.some((token) => token.name === "leaked-secret")).toBe(
      false,
    );
  });
});

describe("size caps", () => {
  it("returns 413 for oversized HTTP bodies before JSON.parse", async () => {
    started = await startHttpServer({ port: 0, host: "127.0.0.1" });
    const oversized = "x".repeat(MAX_HTTP_BODY_BYTES + 10);
    const response = await fetch(`http://127.0.0.1:${started.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: oversized,
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/exceeds/),
    });
  });

  it("rejects oversized MCP code and tokens before charging", async () => {
    const charges: string[] = [];
    setChargeAdapter(async (eventName) => {
      charges.push(eventName);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    });
    started = await startHttpServer({ port: 0, host: "127.0.0.1" });

    const hugeCode = await mcpRpc(started.port, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "audit_code_snippet",
        arguments: { code: "a".repeat(MAX_MCP_CODE_BYTES + 1) },
      },
    });
    expect(hugeCode.json?.result?.isError).toBe(true);
    expect(hugeCode.json?.result?.content?.[0]?.text ?? "").toMatch(
      /code exceeds/,
    );

    const hugeTokens = await mcpRpc(started.port, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "suggest_token_for_value",
        arguments: {
          value: "#fff",
          tokens: "b".repeat(MAX_TOKENS_BYTES + 1),
        },
      },
    });
    expect(hugeTokens.json?.result?.isError).toBe(true);
    expect(hugeTokens.json?.result?.content?.[0]?.text ?? "").toMatch(
      /tokens exceeds/,
    );
    expect(charges).toEqual([]);
  });

  it("rejects oversized Buoy config files before reading", async () => {
    const root = tempDir("buoy-big-config-");
    writeFileSync(
      join(root, ".buoy.yaml"),
      `project:\n  name: ${"n".repeat(70_000)}\n`,
    );
    await expect(loadSafeProjectConfig(root)).rejects.toThrow(/exceeds/);
  });
});

describe("git env, private IPs, and clone guards", () => {
  it("builds a sanitized git env that drops Actor secrets", () => {
    const env = gitChildEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      TMPDIR: "/tmp",
      LANG: "C",
      LC_ALL: "C",
      APIFY_TOKEN: "secret-apify",
      ACTOR_ID: "actor",
      GITHUB_TOKEN: "gh-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/tmp/home");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.APIFY_TOKEN).toBeUndefined();
    expect(env.ACTOR_ID).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(JSON.stringify(env)).not.toMatch(/secret/);
  });

  it.each([
    ["127.0.0.1", true],
    ["127.1.2.3", true],
    ["0.0.0.0", true],
    ["0.1.2.3", true],
    ["10.0.0.1", true],
    ["100.64.0.1", true],
    ["100.127.255.255", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["192.168.1.1", true],
    ["169.254.1.1", true],
    ["::1", true],
    ["fc00::1", true],
    ["fd12:3456:789a::1", true],
    ["fe80::1", true],
    ["febf::1", true],
    ["::ffff:127.0.0.1", true],
    ["::ffff:10.0.0.1", true],
    ["::ffff:7f00:1", true],
    ["8.8.8.8", false],
    ["1.1.1.1", false],
    ["2001:4860:4860::8888", false],
  ] as const)("classifies %s as private=%s", (ip, expected) => {
    expect(isPrivateIp(ip)).toBe(expected);
  });

  it("aborts oversized clones and cleans the temp directory", async () => {
    const root = tempDir("buoy-clone-size-");
    writeFileSync(join(root, "blob.bin"), "x".repeat(64));
    await expect(assertCloneSize(root, 16)).rejects.toThrow(/larger than 16/);

    const listingBefore = await readdir(tmpdir());
    await expect(
      clonePublicGitHubRepo({
        repositoryUrl:
          "https://github.com/ahoybuoy/this-repo-does-not-exist-buoy-actor-test",
      }),
    ).rejects.toThrow(/Failed to clone/);
    const listingAfter = await readdir(tmpdir());
    const leaked = listingAfter.filter(
      (name) =>
        name.startsWith("buoy-apify-") && !listingBefore.includes(name),
    );
    expect(leaked).toEqual([]);
  });
});

describe("billing order and request IDs", () => {
  it("does not charge invalid repo audits or snippet filenames", async () => {
    const charges: string[] = [];
    setChargeAdapter(async (eventName) => {
      charges.push(eventName);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    });
    started = await startHttpServer({ port: 0, host: "127.0.0.1" });

    const badRepo = await mcpRpc(started.port, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "audit_github_repo",
        arguments: { repositoryUrl: "https://gitlab.com/ahoybuoy/buoy" },
      },
    });
    expect(badRepo.json?.result?.isError).toBe(true);

    const badFile = await mcpRpc(started.port, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "audit_code_snippet",
        arguments: {
          filename: "../etc/passwd",
          code: "const x = 1;",
        },
      },
    });
    expect(badFile.json?.result?.isError).toBe(true);
    expect(charges).toEqual([]);
  });

  it("ignores client-supplied x-actor-request-id for charge dedupe", async () => {
    const requestIds: Array<string | undefined> = [];
    setChargeAdapter(async (_eventName, options) => {
      requestIds.push(options?.requestId);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    });
    started = await startHttpServer({ port: 0, host: "127.0.0.1" });
    await mcpRpc(
      started.port,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_drift_rules", arguments: {} },
      },
      { "x-actor-request-id": "client-spoofed-id" },
    );
    expect(requestIds).toHaveLength(1);
    expect(requestIds[0]).toBeDefined();
    expect(requestIds[0]).not.toBe("client-spoofed-id");
    expect(requestIds[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });
});

describe("correctness fixes", () => {
  it("writes JSON array token strings to tokens.json", async () => {
    const result = await auditSnippet({
      filename: "Button.tsx",
      code: `export function Button() { return <button>Save</button>; }\n`,
      tokens: '["primary", "secondary", "danger"]',
    });
    expect(result.kind).toBe("snippet-audit");
    expect(result.summary.tokenCount).toBeGreaterThan(0);
  });

  it("returns 400 for a malformed Host header", async () => {
    started = await startHttpServer({ port: 0, host: "127.0.0.1" });
    const malformed = await requestWithHost(started.port, "bad host");
    expect(malformed.status).toBe(400);
    expect(malformed.body).toMatch(/Malformed Host/);
  });

  it("unlinks a pre-existing token symlink instead of overwriting the target", async () => {
    const outside = tempDir("buoy-token-out-");
    const secret = join(outside, "secret.json");
    writeFileSync(secret, '{"keep":true}\n');
    const root = tempDir("buoy-token-in-");
    symlinkSync(secret, join(root, ".buoy-actor-tokens.json"));
    symlinkSync(secret, join(root, ".buoy-actor-tokens.css"));

    await writeInlineTokens(root, { color: { primary: "#1a73e8" } });
    expect(readFileSync(secret, "utf8")).toBe('{"keep":true}\n');
    expect(lstatSync(join(root, ".buoy-actor-tokens.json")).isSymbolicLink()).toBe(
      false,
    );

    await writeInlineTokens(root, ":root { --x: 1px; }\n");
    expect(readFileSync(secret, "utf8")).toBe('{"keep":true}\n');
    expect(lstatSync(join(root, ".buoy-actor-tokens.css")).isSymbolicLink()).toBe(
      false,
    );
  });
});
