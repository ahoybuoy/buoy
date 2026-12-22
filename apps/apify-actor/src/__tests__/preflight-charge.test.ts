import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setChargeAdapter } from "../charge.js";
import { startHttpServer, type StartedServer } from "../http-server.js";

const { clonePublicGitHubRepo } = vi.hoisted(() => ({
  clonePublicGitHubRepo: vi.fn(),
}));

vi.mock("../github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../github.js")>();
  return {
    ...actual,
    clonePublicGitHubRepo,
    cleanupClone: vi.fn(async () => undefined),
  };
});

let started: StartedServer | undefined;

afterEach(async () => {
  setChargeAdapter(null);
  clonePublicGitHubRepo.mockReset();
  if (started) {
    await started.close();
    started = undefined;
  }
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "buoy-preflight-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "fixture", private: true }),
  );
  writeFileSync(join(root, "src", "A.tsx"), "export function A() { return null; }\n");
  writeFileSync(join(root, "src", "B.tsx"), "export function B() { return null; }\n");
  return root;
}

async function auditRepo(
  port: number,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "audit_github_repo", arguments: args },
    }),
  });
  const json = (await response.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return {
    isError: Boolean(json.result?.isError),
    text: json.result?.content?.[0]?.text ?? "",
  };
}

describe("preflight before charge", () => {
  it("does not charge when maxFiles is exceeded", async () => {
    const charges: string[] = [];
    setChargeAdapter(async (eventName) => {
      charges.push(eventName);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    });
    const root = fixtureRoot();
    clonePublicGitHubRepo.mockResolvedValue({
      workDir: root,
      projectRoot: root,
      parsed: {
        owner: "example",
        repo: "fixture",
        cloneUrl: "https://github.com/example/fixture.git",
        htmlUrl: "https://github.com/example/fixture",
      },
      ref: "main",
    });

    started = await startHttpServer({ port: 0, host: "127.0.0.1" });
    const result = await auditRepo(started.port, {
      repositoryUrl: "https://github.com/example/fixture",
      maxFiles: 1,
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/maxFiles/);
    expect(charges).toEqual([]);
  });

  it("strips a repo config symlink escape before scanning", async () => {
    const charges: string[] = [];
    setChargeAdapter(async (eventName) => {
      charges.push(eventName);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    });
    const outside = mkdtempSync(join(tmpdir(), "buoy-preflight-out-"));
    writeFileSync(
      join(outside, "secret.yaml"),
      "project:\n  name: leaked-from-outside\n",
    );
    const root = fixtureRoot();
    symlinkSync(join(outside, "secret.yaml"), join(root, ".buoy.yaml"));
    clonePublicGitHubRepo.mockResolvedValue({
      workDir: root,
      projectRoot: root,
      parsed: {
        owner: "example",
        repo: "fixture",
        cloneUrl: "https://github.com/example/fixture.git",
        htmlUrl: "https://github.com/example/fixture",
      },
      ref: "main",
    });

    started = await startHttpServer({ port: 0, host: "127.0.0.1" });
    const result = await auditRepo(started.port, {
      repositoryUrl: "https://github.com/example/fixture",
    });
    expect(result.text).not.toMatch(/leaked-from-outside/);
    expect(result.isError).toBe(false);
    expect(charges).toEqual(["drift-audit"]);
  });
});
