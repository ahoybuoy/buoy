import { afterEach, describe, expect, it } from "vitest";
import { startHttpServer, type StartedServer } from "../http-server.js";
import { setChargeAdapter } from "../charge.js";
import { CHARGE_EVENTS } from "../types.js";

let started: StartedServer | undefined;

afterEach(async () => {
  setChargeAdapter(null);
  if (started) {
    await started.close();
    started = undefined;
  }
});

async function mcpRpc(
  port: number,
  body: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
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

describe("Standby HTTP MCP server", () => {
  it("answers health checks and the Apify readiness probe", async () => {
    started = await startHttpServer({ port: 0, host: "127.0.0.1" });
    const health = await fetch(`http://127.0.0.1:${started.port}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", mcp: "/mcp" });

    const ready = await fetch(`http://127.0.0.1:${started.port}/`, {
      headers: { "x-apify-container-server-readiness-probe": "1" },
    });
    expect(ready.status).toBe(200);
    expect(await ready.text()).toBe("ready");
  });

  it("lists MCP tools and executes a light-read tool", async () => {
    const charges: string[] = [];
    setChargeAdapter(async (eventName) => {
      charges.push(eventName);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    });

    started = await startHttpServer({ port: 0, host: "127.0.0.1" });

    const listed = await mcpRpc(started.port, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    expect(listed.status).toBe(200);
    const tools = listed.json?.result?.tools ?? [];
    const names = tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "audit_github_repo",
        "audit_code_snippet",
        "list_drift_rules",
        "suggest_token_for_value",
      ]),
    );

    const called = await mcpRpc(started.port, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_drift_rules", arguments: {} },
    });
    expect(called.status).toBe(200);
    const text = called.json?.result?.content?.[0]?.text ?? called.text;
    expect(text).toMatch(/hardcoded-value/);
    expect(charges).toContain(CHARGE_EVENTS.lightRead);
  });

  it("executes snippet audit and charges the drift-audit event", async () => {
    const charges: string[] = [];
    setChargeAdapter(async (eventName) => {
      charges.push(eventName);
      return { eventChargeLimitReached: false, chargedCount: 1 };
    });
    started = await startHttpServer({ port: 0, host: "127.0.0.1" });

    const called = await mcpRpc(started.port, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "audit_code_snippet",
        arguments: {
          filename: "Button.tsx",
          code: 'export function Button() { return <button style={{ color: "#1a73e8" }} />; }',
          tokens: { color: { primary: { $value: "#1a73e8", $type: "color" } } },
        },
      },
    });
    expect(called.status).toBe(200);
    const text = called.json?.result?.content?.[0]?.text ?? called.text;
    expect(text).toMatch(/snippet-audit|#1a73e8|hardcoded/i);
    expect(charges).toContain(CHARGE_EVENTS.driftAudit);
  });
});
